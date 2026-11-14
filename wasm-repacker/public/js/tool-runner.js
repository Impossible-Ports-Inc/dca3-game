// Runs one of the wasm command line tools once, the way a Makefile recipe
// would: fresh process (module instance), some input files, argv, and the
// output files collected afterwards. Works in a Web Worker and in node.
//
// job = {
//   tool:    'texconv',
//   args:    ['in/a.txd', 'out/a.txd', ...],
//   files:   [{ path, data }]   Uint8Array -> /work/<path> (in memory)
//                               Blob/File  -> /blob/<path> (read lazily, not copied)
//   mkdirs:  ['out', ...]       extra directories under /work
//   env:     { NAME: 'value' }
//   outputs: ['out/a.txd']      files to return (relative to /work)
//   outputDir: { dir, only? }   return every file (or just the `only` names) of a directory
//   sink:    'big.cdi'          this output is streamed into a Blob instead of memory
//   discard: ['unused.bin']     outputs the tool insists on writing but nobody wants
//   ownMemory: true             the tool brings its own memory (the 64-bit mkdcdisc64)
//   progress: true              report "Step...  42%" style terminal output as it is printed,
//                               through the onProgress({ label, percent }) argument
// }
// returns { code, outputs: [{ path, data }], sink?: Blob, log }

const isNode = typeof process !== 'undefined' && !!process.versions?.node;
const tools = new Map();

async function loadTool(baseUrl, name) {
  let t = tools.get(name);
  if (!t) {
    t = (async () => {
      const jsUrl = new URL(`${name}.mjs`, baseUrl);
      const wasmUrl = new URL(`${name}.wasm`, baseUrl);
      let wasmModule;
      if (wasmUrl.protocol === 'file:') {
        const fs = await import('node:fs/promises');
        wasmModule = await WebAssembly.compile(await fs.readFile(wasmUrl));
      } else {
        wasmModule = await WebAssembly.compileStreaming(fetch(wasmUrl));
      }
      const { default: factory } = await import(jsUrl.href);
      return { factory, wasmModule };
    })();
    tools.set(name, t);
  }
  return t;
}

function mkdirp(FS, dir) {
  let cur = '';
  for (const part of dir.split('/')) {
    if (!part) { if (!cur) cur = '/'; continue; }
    cur = cur.endsWith('/') ? cur + part : cur + '/' + part;
    try { FS.mkdir(cur); } catch (e) { /* exists */ }
  }
}
const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

// A write-only character device that turns sequential writes into a Blob,
// so a ~1GB disc image never has to sit in the wasm heap or in MEMFS.
function makeSink(FS, path, major, discard = false) {
  const CHUNK = 16 << 20;
  const parts = [];
  let buf = new Uint8Array(CHUNK), used = 0, total = 0;
  const flush = () => { if (used) { if (!discard) parts.push(new Blob([buf.subarray(0, used)])); used = 0; } };
  const dev = FS.makedev(major, 0);
  FS.registerDevice(dev, {
    open(stream) { stream.seekable = true; },
    close() {},
    read() { return 0; },
    write(stream, buffer, offset, length, position) {
      if (position !== undefined && position !== total) {
        throw new Error(`sink ${path}: non-sequential write at ${position}, expected ${total}`);
      }
      let done = 0;
      while (done < length) {
        const n = Math.min(length - done, CHUNK - used);
        buf.set(buffer.subarray(offset + done, offset + done + n), used);
        used += n; done += n;
        if (used === CHUNK) flush();
      }
      total += length;
      return length;
    },
    llseek(stream, offset, whence) {
      const pos = whence === 0 ? offset : whence === 1 ? stream.position + offset : total + offset;
      if (pos !== total) throw new FS.ErrnoError(29 /* ESPIPE */);
      return pos;
    },
  });
  FS.mkdev(path, 0o666, dev);
  return { finish() { flush(); buf = null; return new Blob(parts); } };
}

// WORKERFS does one synchronous blob read per read() call, which is very slow
// for tools that read in small pieces (iostreams use 4KB). Read ahead instead.
function addReadAhead(WORKERFS, onRead) {
  const WINDOW = 8 << 20;
  const reader = new FileReaderSync();
  let cache = null; // { node, pos, data }
  WORKERFS.stream_ops.read = (stream, buffer, offset, length, position) => {
    const node = stream.node;
    if (position >= node.size || length <= 0) return 0;
    const end = Math.min(node.size, position + length);
    if (!cache || cache.node !== node || position < cache.pos || end > cache.pos + cache.data.length) {
      const upto = Math.min(node.size, Math.max(end, position + WINDOW));
      const data = new Uint8Array(reader.readAsArrayBuffer(node.contents.slice(position, upto)));
      if (end - position >= WINDOW) { // big read: no point in caching
        buffer.set(data, offset);
        onRead?.(data.length);
        return data.length;
      }
      cache = { node, pos: position, data };
    }
    const from = position - cache.pos;
    buffer.set(cache.data.subarray(from, from + (end - position)), offset);
    onRead?.(end - position);
    return end - position;
  };
}

// One wasm memory per worker, shared by all tool runs in it. Browsers reserve
// a lot of address space per WebAssembly.Memory and cap the total (Chrome: about
// a hundred alive at once); creating one per run exhausts that long before the
// garbage collector gets around to the dead ones.
// Before each run the part the previous run used is zeroed, so the tool starts
// from the same state as in a new memory.
const PAGE = 65536;
const INITIAL_PAGES = (64 << 20) / PAGE;  // >= the largest -sINITIAL_MEMORY of the tools
const MAX_PAGES = (4 * 2 ** 30) / PAGE;   // == -sMAXIMUM_MEMORY
const RECYCLE_ABOVE = 512 << 20;          // a memory grown past this is not worth keeping
let memory = null;
let dirtyTop = 0;

function acquireMemory() {
  if (memory && memory.buffer.byteLength > RECYCLE_ABOVE) memory = null;
  if (!memory) {
    memory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: MAX_PAGES });
  } else if (dirtyTop > 0) {
    new Uint8Array(memory.buffer, 0, Math.min(dirtyTop, memory.buffer.byteLength)).fill(0);
  }
  dirtyTop = memory.buffer.byteLength; // until the run reports how much it really used
  return memory;
}

// Terminal-style output, character by character: a progress line is rewritten in place
// with '\r' ("Writing disc image...   42%") and only ends in '\n' when the step is done.
function progressOutput(log, onProgress) {
  const decoder = new TextDecoder();
  let bytes = [];
  let last = '';
  let redrawn = false; // the current line has been rewritten with '\r'
  const segment = () => {
    const text = decoder.decode(new Uint8Array(bytes));
    bytes = [];
    if (text.trim()) last = text;
    const m = /^\s*(.*?)\.\.\.\s*(?:(\d+)%|(Done\.))?/.exec(text);
    if (m && m[1]) onProgress?.({ label: m[1], percent: m[3] ? 100 : m[2] ? Number(m[2]) : 0 });
  };
  return (ch) => {
    if (ch === null || ch === undefined) return;
    if (ch === 10) { segment(); if (last) log.push(last); last = ''; redrawn = false; }
    else if (ch === 13) { segment(); redrawn = true; }
    else {
      bytes.push(ch);
      // a step announces itself ("Gathering input files...") before it starts working
      const n = bytes.length;
      if (!redrawn && ch === 46 && n > 3 && bytes[n - 2] === 46 && bytes[n - 3] === 46) {
        onProgress?.({ label: decoder.decode(new Uint8Array(bytes.slice(0, n - 3))).trim(), percent: 0 });
      }
    }
  };
}

export async function runTool(baseUrl, job, onProgress) {
  const { factory, wasmModule } = await loadTool(baseUrl, job.tool);
  const log = [];
  const output = job.progress ? progressOutput(log, onProgress) : null;
  const wasmMemory = job.ownMemory ? null : acquireMemory();
  let instantiateFailed;
  const failed = new Promise((_, reject) => { instantiateFailed = reject; });
  const M = await Promise.race([failed, factory({
    noInitialRun: true,
    ...(wasmMemory ? { wasmMemory } : {}),
    thisProgram: job.tool,
    // The environment is captured during startup, so it has to be set before the runtime initializes.
    preRun: [(mod) => {
      Object.assign(mod.ENV, job.env || {});
      if (output) {
        // Keep stdout/stderr terminals (the tool only prints percentages to a terminal),
        // but see every character as it is written instead of whole lines.
        for (const ops of [mod.TTY.default_tty_ops, mod.TTY.default_tty1_ops]) {
          ops.put_char = (tty, ch) => output(ch);
          ops.fsync = () => {};
        }
      }
    }],
    print: (s) => { log.push(s); if (job.echo) console.log(s); },
    printErr: (s) => log.push(s),
    instantiateWasm(imports, done) {
      // A module that still defines its own memory would silently ignore ours.
      if (wasmMemory && !WebAssembly.Module.imports(wasmModule).some((i) => i.kind === 'memory')) {
        instantiateFailed(new Error(`${job.tool}.wasm was not built with -sIMPORTED_MEMORY`));
        return {};
      }
      WebAssembly.instantiate(wasmModule, imports)
        .then((instance) => done(instance, wasmModule), instantiateFailed);
      return {};
    },
  })]);
  const { FS } = M;

  FS.mkdir('/work');
  FS.mkdir('/blob');
  for (const d of job.mkdirs || []) mkdirp(FS, '/work/' + d);

  const blobs = [];
  for (const f of job.files || []) {
    if (f.data instanceof Uint8Array) {
      mkdirp(FS, '/work/' + dirname(f.path));
      FS.writeFile('/work/' + f.path, f.data, { canOwn: true });
    } else if (isNode) {
      // No FileReaderSync in node: load the blob into memory instead.
      mkdirp(FS, '/blob/' + dirname(f.path));
      FS.writeFile('/blob/' + f.path, new Uint8Array(await f.data.arrayBuffer()), { canOwn: true });
    } else {
      blobs.push({ name: f.path, data: f.data });
    }
  }
  if (blobs.length) {
    // With `progress`, how much of the input has been read so far is reported as well.
    let onRead;
    if (job.progress && onProgress) {
      const total = blobs.reduce((n, b) => n + b.data.size, 0) || 1;
      let read = 0, shown = -1;
      onRead = (n) => {
        read += n;
        const percent = Math.min(100, Math.floor(100 * read / total));
        if (percent !== shown) { shown = percent; onProgress({ label: 'Reading input files', percent }); }
      };
    }
    addReadAhead(M.WORKERFS, onRead);
    FS.mount(M.WORKERFS, { blobs }, '/blob');
  }

  for (const o of job.outputs || []) mkdirp(FS, '/work/' + dirname(o));
  if (job.outputDir) mkdirp(FS, '/work/' + job.outputDir.dir);
  let sink = null;
  if (job.sink) {
    mkdirp(FS, '/work/' + dirname(job.sink));
    sink = makeSink(FS, '/work/' + job.sink, 64);
  }
  (job.discard || []).forEach((p, i) => {
    mkdirp(FS, '/work/' + dirname(p));
    makeSink(FS, '/work/' + p, 65 + i, true);
  });
  FS.chdir('/work');

  let code;
  try {
    code = M.callMain(job.args.map(String));
  } catch (e) {
    log.push(String(e && e.message ? e.message : e));
    code = -1;
  }
  // A tool whose main() gets suspended and resumed (mkdcdisc) reports its status separately.
  if (code === 0 && M._tool_exit_code) code = M._tool_exit_code();

  // Everything a run touches lies below the top of its heap.
  if (wasmMemory) {
    try { dirtyTop = M._sbrk(0) >>> 0; } catch (e) { dirtyTop = wasmMemory.buffer.byteLength; }
  }

  const result = { code, outputs: [], log: '' };
  // tell the pool when this worker's memory has grown big, so it can start a fresh worker
  if (!wasmMemory || wasmMemory.buffer.byteLength > RECYCLE_ABOVE) result.recycle = true;
  if (code === 0) {
    const collect = (path) => {
      try {
        result.outputs.push({ path, data: FS.readFile('/work/' + path) });
      } catch (e) {
        log.push(`missing output: ${path}`);
        result.code = -2;
      }
    };
    for (const o of job.outputs || []) collect(o);
    if (job.outputDir) {
      const { dir, only } = job.outputDir;
      const names = only || FS.readdir('/work/' + dir).filter((n) => n !== '.' && n !== '..');
      for (const n of names) collect(dir + '/' + n);
    }
    if (sink) result.sink = sink.finish();
  }
  if (result.code !== 0 || job.wantLog) result.log = log.join('\n');
  return result;
}

export function transferList(result) {
  return result.outputs.map((o) => o.data.buffer);
}
