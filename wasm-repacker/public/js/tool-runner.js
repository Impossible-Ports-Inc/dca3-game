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
function makeSink(FS, path, major) {
  const CHUNK = 16 << 20;
  const parts = [];
  let buf = new Uint8Array(CHUNK), used = 0, total = 0;
  const flush = () => { if (used) { parts.push(new Blob([buf.subarray(0, used)])); used = 0; } };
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
function addReadAhead(WORKERFS) {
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
        return data.length;
      }
      cache = { node, pos: position, data };
    }
    const from = position - cache.pos;
    buffer.set(cache.data.subarray(from, from + (end - position)), offset);
    return end - position;
  };
}

export async function runTool(baseUrl, job) {
  const { factory, wasmModule } = await loadTool(baseUrl, job.tool);
  const log = [];
  const M = await factory({
    noInitialRun: true,
    thisProgram: job.tool,
    // The environment is captured during startup, so it has to be set before the runtime initializes.
    preRun: [(mod) => Object.assign(mod.ENV, job.env || {})],
    print: (s) => { log.push(s); if (job.echo) console.log(s); },
    printErr: (s) => log.push(s),
    instantiateWasm(imports, done) {
      WebAssembly.instantiate(wasmModule, imports).then((instance) => done(instance, wasmModule));
      return {};
    },
  });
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
    addReadAhead(M.WORKERFS);
    FS.mount(M.WORKERFS, { blobs }, '/blob');
  }

  for (const o of job.outputs || []) mkdirp(FS, '/work/' + dirname(o));
  if (job.outputDir) mkdirp(FS, '/work/' + job.outputDir.dir);
  let sink = null;
  if (job.sink) {
    mkdirp(FS, '/work/' + dirname(job.sink));
    sink = makeSink(FS, '/work/' + job.sink, 64);
  }
  FS.chdir('/work');

  let code;
  try {
    code = M.callMain(job.args.map(String));
  } catch (e) {
    log.push(String(e && e.message ? e.message : e));
    code = -1;
  }

  const result = { code, outputs: [], log: '' };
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
