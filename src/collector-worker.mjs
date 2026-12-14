import { statSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';

const source = new URL('./collector.mjs', import.meta.url);
let version;
let collector;

// Retain hot reloading for the collector. Pricing overrides are refreshed
// independently by the collector on every scan.
parentPort.on('message', async ({ id, method, args }) => {
  try {
    const mtime = statSync(source).mtimeMs;
    if (version !== mtime) {
      version = mtime;
      collector = import(source.href + '?v=' + mtime);
    }
    const api = await collector;
    const value = await api[method](...args);
    parentPort.postMessage({ id, value });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message || String(error) });
  }
});
