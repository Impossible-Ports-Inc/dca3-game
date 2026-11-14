// Web Worker: executes tool jobs sent by pool.js.
import { runTool, transferList } from './tool-runner.js';

self.onmessage = async (ev) => {
  const { id, baseUrl, job } = ev.data;
  try {
    const result = await runTool(baseUrl, job, (progress) => self.postMessage({ id, progress }));
    self.postMessage({ id, result }, transferList(result));
  } catch (e) {
    self.postMessage({ id, error: String(e && e.stack ? e.stack : e) });
  }
};
