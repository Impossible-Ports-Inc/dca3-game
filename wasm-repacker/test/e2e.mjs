// End-to-end test in headless Chromium (playwright-core):
//   node test/e2e.mjs <GTA_DIR> <out.cdi> [disc option, e.g. 0n|2p] [modDir]   (GAME=liberty|miami)
// Serves public/, feeds the game folder to the page, runs the repack and saves the .cdi.
// Also dumps sha1 of every file of the disc tree to <out.cdi>.sha1 for comparison with a native repack.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [gtaDir, outCdi, forDisc = '0n', modDir] = process.argv.slice(2);
const game = process.env.GAME || 'liberty';
const require = createRequire(process.env.PLAYWRIGHT_DIR ? process.env.PLAYWRIGHT_DIR + '/' : import.meta.url);
const { chromium } = require('playwright-core');

const port = 8123;
const server = spawn(process.execPath, [path.join(root, 'scripts/serve.mjs'), path.join(root, 'public'), port], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 500));

// A persistent profile, like a normal browser window: large Blobs can then be kept on disk.
// (In incognito-style contexts Chrome keeps Blobs in memory only, and a ~2GB image does not fit.)
const profile = fs.mkdtempSync(path.join(path.dirname(path.resolve(outCdi)), 'profile-'));
const browser = await chromium.launchPersistentContext(profile, { executablePath: process.env.CHROME || undefined, acceptDownloads: true });
try {
  const page = await browser.newPage();
  await page.addInitScript(() => { window.__keepTree = true; });
  if (process.env.NO64) await page.addInitScript(() => { window.__noWasm64 = true; });
  page.on('console', (m) => { if (m.type() === 'error') console.log('[console]', m.text().slice(0, 500)); });
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 500)));
  await page.goto(`http://localhost:${port}/${game}/`);
  await page.setInputFiles('#pick-game', gtaDir);
  console.log('game:', await page.textContent('#drop-game .status'));
  if (modDir) {
    await page.setInputFiles('#pick-mod', modDir);
    console.log('mod:', await page.textContent('#drop-mod .status'));
  }
  await page.selectOption('#for-disc', forDisc);
  if (process.env.JOBS) await page.fill('#jobs', process.env.JOBS);
  const t0 = Date.now();
  await page.click('#start');
  const timer = setInterval(async () => {
    const rows = await page.$$eval('.phase', (els) => els.map((e) => e.querySelector('.name').textContent + ' ' + e.querySelector('.count').textContent).join(' | ')).catch(() => '');
    console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${rows}`);
  }, Number(process.env.TICK || 15000));
  await page.waitForFunction(() => window.__result || window.__error, null, { timeout: 60 * 60 * 1000 });
  clearInterval(timer);
  console.log(await page.textContent('#log'));
  const err = await page.evaluate(() => window.__error);
  if (err) { console.log('notice:', await page.textContent('#notice')); throw new Error('repack failed: ' + err); }

  const hashes = await page.evaluate(async () => {
    const out = {};
    for (const [p, blob] of window.__repacker.out) {
      const d = await crypto.subtle.digest('SHA-1', await blob.arrayBuffer());
      out[p] = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('') + ' ' + blob.size;
    }
    return out;
  });
  fs.writeFileSync(outCdi + '.sha1', Object.entries(hashes).sort().map(([p, h]) => `${h}  ${p}`).join('\n') + '\n');

  console.log('result:', await page.textContent('#result'));
  console.log('notice:', await page.textContent('#notice'));
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
  const dl = page.waitForEvent('download');
  await page.click('#result a.dl');
  const download = await dl;
  await download.saveAs(outCdi);
  console.log('saved', outCdi, fs.statSync(outCdi).size, `total ${((Date.now() - t0) / 1000).toFixed(0)}s`);
} finally {
  await browser.close();
  server.kill();
  fs.rmSync(profile, { recursive: true, force: true });
}
