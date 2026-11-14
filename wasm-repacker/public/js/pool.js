// A small pool of tool workers with a job queue (think `make -jN`).
// Jobs carry a rough memory estimate so that a few huge ones (the radio
// station streams) do not all run at the same time.

export class ToolPool {
  constructor({ baseUrl, size, memBudget = 3 * 2 ** 30, createWorker }) {
    this.baseUrl = baseUrl;
    this.memBudget = memBudget;
    this.memInUse = 0;
    this.queue = [];
    this.idle = [];
    this.workers = [];
    this.pending = new Map();
    this.nextId = 1;
    this.dead = null;
    this.make = createWorker ||
      (() => new Worker(new URL('./tool-worker.js', import.meta.url), { type: 'module' }));
    for (let i = 0; i < size; i++) this.idle.push(this._spawn());
  }

  _spawn() {
    const w = this.make();
    w.onmessage = (ev) => this._done(w, ev.data);
    w.onerror = (ev) => this._fail(new Error('worker error: ' + (ev.message || ev)));
    this.workers.push(w);
    return w;
  }

  // Terminating a worker is the one way to give its wasm memory back right away.
  _replace(w) {
    w.terminate();
    this.workers[this.workers.indexOf(w)] = null;
    this.workers = this.workers.filter(Boolean);
    return this._spawn();
  }

  // job: see tool-runner.js.
  // opts: { mem: estimated bytes, priority: higher runs first, onProgress: for jobs with progress: true }
  run(job, { mem = 64 << 20, priority = 0, onProgress } = {}) {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise((resolve, reject) => {
      this.queue.push({ job, mem, priority, onProgress, resolve, reject, seq: this.nextId });
      this.queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      this.nextId++;
      this._pump();
    });
  }

  _pump() {
    while (this.idle.length && this.queue.length) {
      // First queued job that fits in the memory budget; always allow one job to run.
      let idx = this.queue.findIndex((q) => this.memInUse === 0 || this.memInUse + q.mem <= this.memBudget);
      if (idx < 0) return;
      const item = this.queue.splice(idx, 1)[0];
      const w = this.idle.pop();
      const id = this.nextId++;
      this.memInUse += item.mem;
      this.pending.set(id, item);
      const transfer = [];
      for (const f of item.job.files || []) {
        if (f.transfer && f.data instanceof Uint8Array) transfer.push(f.data.buffer);
      }
      w.postMessage({ id, baseUrl: this.baseUrl, job: item.job }, transfer);
    }
  }

  _done(w, msg) {
    const item = this.pending.get(msg.id);
    if (!item) return;
    if (msg.progress) { item.onProgress?.(msg.progress); return; }
    this.pending.delete(msg.id);
    this.memInUse -= item.mem;
    const outOfMemory = msg.error && /out of memory|cannot allocate|cannot enlarge|oom/i.test(msg.error);
    this.idle.push(outOfMemory || msg.result?.recycle ? this._replace(w) : w);
    if (outOfMemory && !item.retried && !(item.job.files || []).some((f) => f.transfer)) {
      // memory pressure from other jobs: try once more, on its own
      item.retried = true;
      item.mem = Math.max(item.mem, this.memBudget);
      this.queue.unshift(item);
    } else if (msg.error) {
      item.reject(new Error(`${item.job.tool}: ${msg.error}`));
    } else if (msg.result.code !== 0) {
      item.reject(new Error(
        `${item.job.tool} ${item.job.args.join(' ')}\nfailed with exit code ${msg.result.code}\n${msg.result.log}`));
    } else {
      item.resolve(msg.result);
    }
    this._pump();
  }

  _fail(err) {
    this.dead = err;
    for (const item of [...this.pending.values(), ...this.queue]) item.reject(err);
    this.pending.clear();
    this.queue = [];
  }

  terminate() {
    this._fail(new Error('cancelled'));
    for (const w of this.workers) w?.terminate();
    this.workers = [];
    this.idle = [];
  }
}
