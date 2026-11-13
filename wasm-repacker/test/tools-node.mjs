// Runs individual wasm tools in node and compares their output byte-for-byte
// with the native repack in ../liberty/repack-data (make -C ../liberty repack-dc).
//   node test/tools-node.mjs <GTA_DIR>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runTool } from '../public/js/tool-runner.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GTA = process.argv[2];
const RD = path.join(root, '../liberty/repack-data');
const base = pathToFileURL(path.join(root, 'public/liberty/wasm') + '/');
const rd = (p) => new Uint8Array(fs.readFileSync(p));
let failed = 0;

async function check(name, job, expectedPath) {
  const t0 = performance.now();
  const r = await runTool(base, job);
  const ms = (performance.now() - t0).toFixed(0);
  if (r.code !== 0) { failed++; console.log(`FAIL ${name}: exit ${r.code}\n${r.log}`); return r; }
  if (expectedPath) {
    const exp = rd(expectedPath), got = r.outputs[0].data;
    let diff = exp.length !== got.length ? Infinity : 0;
    if (diff === 0) for (let i = 0; i < exp.length; i++) if (exp[i] !== got[i]) diff++;
    if (diff) failed++;
    console.log(`${diff ? 'DIFF' : 'ok  '} ${name} (${got.length} bytes, ${ms} ms)` +
      (diff ? ` expected ${exp.length} bytes, ${diff} bytes differ` : ''));
  } else console.log(`ok   ${name} (${ms} ms)`);
  return r;
}

const only = process.argv[3];
const want = (n) => !only || n.includes(only);

for (const n of ['yardie.dff', 'kuruma.dff', 'comNbtm.dff', 'player.dff']) {
  if (want('dff') && fs.existsSync(`${RD}/img-orig/${n}`))
    await check(`texconv ${n}`, { tool: 'texconv', args: [`in/${n}`, `out/${n}`], mkdirs: ['repack-data'],
      files: [{ path: `in/${n}`, data: rd(`${RD}/img-orig/${n}`) }], outputs: [`out/${n}`] }, `${RD}/img-dc/${n}`);
}
for (const n of ['8balls.txd', 'kuruma.txd', 'generic.txd', 'player.txd']) {
  if (want('txd') && fs.existsSync(`${RD}/img-orig/${n}`))
    await check(`texconv ${n}`, { tool: 'texconv', args: [`in/${n}`, `out/${n}`, 512, 512, '-e', 'PVRTEX', '-d', 'HALF'],
      mkdirs: ['repack-data'], files: [{ path: `in/${n}`, data: rd(`${RD}/img-orig/${n}`) }], outputs: [`out/${n}`] },
      `${RD}/img-dc/${n}`);
}
if (want('ifp')) await check('animtool ped.ifp', { tool: 'animtool', args: ['in.ifp', 'out.ifp'],
  files: [{ path: 'in.ifp', data: rd(`${GTA}/anim/ped.ifp`) }], outputs: ['out.ifp'] }, `${RD}/liberty/anim/ped.ifp`);
if (want('col')) await check('coltool vehicles.col', { tool: 'coltool', args: ['in.col', 'out.col'],
  files: [{ path: 'in.col', data: rd(`${GTA}/models/Coll/vehicles.col`) }], outputs: ['out.col'] },
  `${RD}/liberty/models/Coll/vehicles.col`);
if (want('sfx')) await check('aud2adpcm -raw sfx_10', { tool: 'aud2adpcm', args: ['-raw', 'in.wav', 'out.pcm'],
  files: [{ path: 'in.wav', data: rd(`${RD}/sfx-orig/sfx_10.wav`) }], outputs: ['out.pcm'] }, `${RD}/sfx-dc/sfx_10.pcm`);
if (want('mp3')) await check('aud2adpcm -t JB.mp3', { tool: 'aud2adpcm', args: ['-t', 'JB.mp3', 'out.APM'],
  files: [{ path: 'JB.mp3', data: rd(`${GTA}/audio/JB.mp3`) }], outputs: ['out.APM'] }, `${RD}/liberty/stream/JB.APM`);
if (want('wav')) await check('aud2adpcm -t police.wav', { tool: 'aud2adpcm', args: ['-t', 'in.wav', 'out.APM'],
  files: [{ path: 'in.wav', data: rd(`${GTA}/audio/police.wav`) }], outputs: ['out.APM'] }, `${RD}/liberty/stream/police.APM`);
if (want('chat')) await check('aud2adpcm -t CHAT.wav', { tool: 'aud2adpcm', args: ['-t', 'in.wav', 'out.APM'],
  files: [{ path: 'in.wav', data: rd(`${GTA}/audio/CHAT.wav`) }], outputs: ['out.APM'] }, `${RD}/liberty/stream/CHAT.APM`);
if (want('img')) {
  const r = await check('imgtool unpack cuts', { tool: 'imgtool', args: ['unpack', 'cuts', 'out'],
    files: [{ path: 'cuts.img', data: rd(`${GTA}/anim/cuts.img`) }, { path: 'cuts.dir', data: rd(`${GTA}/anim/cuts.dir`) }],
    outputDir: { dir: 'out' } });
  let bad = 0;
  for (const o of r.outputs) if (Buffer.compare(Buffer.from(o.data), fs.readFileSync(`${RD}/cuts-orig/${path.basename(o.path)}`))) bad++;
  console.log(`     ${r.outputs.length} files unpacked, ${bad} differ from native`);
  failed += bad;
}
console.log(failed ? `${failed} FAILED` : 'all ok');
process.exit(failed ? 1 : 0);
