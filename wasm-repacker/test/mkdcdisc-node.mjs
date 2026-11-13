// Builds a .cdi from an already repacked directory using the wasm mkdcdisc, in node.
//   node test/mkdcdisc-node.mjs <repacked dir> <elf> <out.cdi> [extra mkdcdisc args...]
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { runTool } from '../public/js/tool-runner.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [dir, elf, out, ...extra] = process.argv.slice(2);
const base = pathToFileURL(path.join(root, 'public/liberty/wasm') + '/');

const files = [];
let total = 0;
(function walk(rel) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(r);
    else { const b = fs.readFileSync(path.join(dir, r)); total += b.length + 4096; files.push({ path: 'disc/' + r, data: new Blob([b]) }); }
  }
})('');
files.push({ path: 'game.elf', data: new Blob([fs.readFileSync(elf)]) });
const name = path.basename(out);
const r = await runTool(base, {
  tool: 'mkdcdisc',
  args: ['-e', '/blob/game.elf', '-o', name, '-D', '/blob/disc', '--allow-overwrite', '--no-banner', '--color', 'never', ...extra],
  files, sink: name, echo: true,
  env: { MKDCDISC_FIFO_BLOCKS: String(Math.ceil(total / 2048) + 65536) },
});
console.log(r.log);
if (r.code !== 0) process.exit(1);
fs.writeFileSync(out, Buffer.from(await r.sink.arrayBuffer()));
console.log('wrote', out, r.sink.size);
