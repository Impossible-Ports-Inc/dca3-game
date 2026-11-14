// Page logic: folder drop zones, options, progress display.
import { ToolPool } from './pool.js';
import { FileSet, Repacker } from './repack.js';

const $ = (id) => document.getElementById(id);

// ---- collecting dropped / picked folders ----------------------------------

function readAllEntries(dirEntry) {
  const reader = dirEntry.createReader();
  return new Promise((resolve, reject) => {
    const all = [];
    const next = () => reader.readEntries((batch) => {
      if (!batch.length) resolve(all);
      else { all.push(...batch); next(); }
    }, reject);
    next();
  });
}
async function walkEntry(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    out.push([prefix + entry.name, file]);
  } else if (entry.isDirectory) {
    const children = await readAllEntries(entry);
    await Promise.all(children.map((c) => walkEntry(c, prefix + entry.name + '/', out)));
  }
}
async function filesFromDrop(dataTransfer) {
  // entries must be grabbed synchronously, before the first await
  const entries = [...dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  const out = [];
  await Promise.all(entries.map((e) => walkEntry(e, '', out)));
  return out;
}
const filesFromInput = (input) => [...input.files].map((f) => [f.webkitRelativePath || f.name, f]);

// Re-roots the list at the folder that directly contains `marker` (a regex on the path).
function reroot(files, marker) {
  let best = null;
  for (const [p] of files) {
    const m = marker.exec(p);
    if (m && (best === null || m.index < best.length)) best = p.slice(0, m.index);
  }
  if (best === null) return null;
  return files.filter(([p]) => p.startsWith(best)).map(([p, f]) => [p.slice(best.length), f]);
}

function setupDrop(zone, input, onFiles) {
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') input.click(); });
  input.addEventListener('change', () => { if (input.files.length) onFiles(filesFromInput(input)); });
  zone.addEventListener('dragover', (e) => { stop(e); zone.classList.add('over'); });
  zone.addEventListener('dragleave', (e) => { stop(e); zone.classList.remove('over'); });
  zone.addEventListener('drop', async (e) => {
    stop(e);
    zone.classList.remove('over');
    setStatus(zone, '', 'Reading folder…');
    try { onFiles(await filesFromDrop(e.dataTransfer)); }
    catch (err) { setStatus(zone, 'bad', 'Could not read the dropped folder: ' + err.message); }
  });
}
function setStatus(zone, cls, text) {
  zone.classList.remove('ready', 'bad');
  if (cls) zone.classList.add(cls);
  zone.querySelector('.status').textContent = text;
}

// ---- app --------------------------------------------------------------------

export async function startApp({ title, required }) {
  const pageUrl = new URL('.', location.href);
  const dataUrl = new URL('data/', pageUrl);
  const wasmUrl = new URL('wasm/', pageUrl);
  const state = { game: null, mod: null, running: false, pool: null };

  // keep the browser from navigating away when a folder is dropped next to a zone
  for (const ev of ['dragover', 'drop']) window.addEventListener(ev, (e) => e.preventDefault());

  const manifest = await (await fetch(new URL('manifest.json', dataUrl))).json();
  $('version').textContent = `${title} · ${manifest.gitVersion}`;
  $('jobs').value = Math.max(1, Math.min(navigator.hardwareConcurrency || 4, 16));

  const requiredRe = new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
  const refresh = () => { $('start').disabled = !state.game || state.running; };

  const gameZone = $('drop-game'), modZone = $('drop-mod');
  setupDrop(gameZone, $('pick-game'), (files) => {
    const rooted = reroot(files, requiredRe);
    if (!rooted) {
      state.game = null;
      setStatus(gameZone, 'bad', `This does not look like the game folder (${required} not found in ${files.length} files).`);
    } else {
      state.game = new FileSet(rooted);
      const mb = rooted.reduce((n, [, f]) => n + f.size, 0) / 2 ** 20;
      setStatus(gameZone, 'ready', `✓ ${rooted.length} files, ${mb.toFixed(0)} MB`);
    }
    refresh();
  });
  setupDrop(modZone, $('pick-mod'), (files) => {
    const rooted = reroot(files, /(^|\/)(img|cuts|sfx|loose)\//i);
    const strip = (l) => l.map(([p, f]) => [p.replace(/^\//, ''), f]);
    if (!rooted) {
      state.mod = null;
      setStatus(modZone, 'bad', 'No img/, cuts/, sfx/ or loose/ subfolder found.');
    } else {
      const used = strip(rooted).filter(([p]) => /^(img|cuts|sfx|loose)\//i.test(p));
      state.mod = new FileSet(used);
      const counts = {};
      for (const [p] of used) { const k = p.split('/')[0].toLowerCase(); counts[k] = (counts[k] || 0) + 1; }
      setStatus(modZone, 'ready', '✓ ' + Object.entries(counts).map(([k, n]) => `${k}: ${n}`).join(', '));
    }
    refresh();
  });

  const logEl = $('log');
  const log = (text) => { logEl.textContent += text + '\n'; logEl.scrollTop = logEl.scrollHeight; };
  const phases = new Map();
  const onProgress = (phase, done, total, label) => {
    let row = phases.get(phase);
    if (!row) {
      row = document.createElement('div');
      row.className = 'phase';
      row.innerHTML = '<span class="name"></span><span class="bar"><i></i></span><span class="count"></span>';
      row.querySelector('.name').textContent = phase;
      $('progress').appendChild(row);
      phases.set(phase, row);
    }
    row.querySelector('i').style.width = total ? `${(100 * done / total).toFixed(1)}%` : '0';
    row.querySelector('.count').textContent = label ?? `${done} / ${total}`;
    row.classList.toggle('done', total > 0 && done >= total);
  };

  const setRunning = (running) => {
    state.running = running;
    $('cancel').hidden = !running;
    for (const z of [gameZone, modZone]) z.classList.toggle('disabled', running);
    for (const id of ['for-disc', 'jobs', 'elf']) $(id).disabled = running;
    refresh();
  };

  $('cancel').addEventListener('click', () => state.pool?.terminate());

  $('start').addEventListener('click', async () => {
    $('progress').textContent = '';
    phases.clear();
    logEl.textContent = '';
    $('error').style.display = 'none';
    $('notice').style.display = 'none';
    $('result').style.display = 'none';
    if (state.resultUrl) { URL.revokeObjectURL(state.resultUrl); state.resultUrl = null; }
    setRunning(true);

    const size = Math.max(1, Math.min(64, parseInt($('jobs').value, 10) || 4));
    state.pool = new ToolPool({ baseUrl: wasmUrl.href, size });
    const repacker = new Repacker({
      manifest, dataUrl, pool: state.pool, game: state.game, mod: state.mod,
      audio: $('for-disc').value[0], padding: $('for-disc').value[1] === 'p',
      format: $('for-disc').value[1] === 'd' ? 'dsiso' : 'cdi',
      elf: $('elf').files[0] || null, onProgress, onLog: log,
      onNotice: (text) => { const n = $('notice'); n.textContent = '⚠ ' + text; n.style.display = 'block'; },
      keepTree: !!window.__keepTree, // automated tests inspect the repacked files
      no64: !!window.__noWasm64,     // ... and exercise the 32-bit fallback
    });
    window.__repacker = repacker; // for debugging / automated tests
    log(`${manifest.projectName} ${manifest.gitVersion}: ${size} parallel jobs` +
      (state.mod ? `, ${state.mod.size} mod files` : ''));
    try {
      const { name, blob, warning } = await repacker.run();
      state.resultUrl = URL.createObjectURL(blob);
      const res = $('result');
      res.textContent = '';
      const a = document.createElement('a');
      a.className = 'dl'; a.href = state.resultUrl; a.download = name;
      a.textContent = `Download ${name}`;
      res.append(a, `${(blob.size / 2 ** 20).toFixed(0)} MB`);
      if (warning && $('for-disc').value[1] === 'p') {
        const w = document.createElement('p');
        w.className = 'warn';
        w.textContent = '⚠ ' + warning;
        res.append(w);
      }
      res.style.display = 'block';
      window.__result = { name, blob };
    } catch (err) {
      console.error(err);
      const box = $('error');
      box.textContent = err.message === 'cancelled' ? 'Cancelled.' : 'Repack failed:\n' + err.message;
      box.style.display = 'block';
      log(String(err.stack || err));
      window.__error = String(err.message);
    } finally {
      state.pool.terminate();
      state.pool = null;
      setRunning(false);
    }
  });
}
