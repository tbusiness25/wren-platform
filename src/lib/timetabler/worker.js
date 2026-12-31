'use strict';
/** Runs the timetabler beside the server, so a long search never holds up anybody's page. jobs.js starts it and listens. */
const { parentPort, workerData } = require('worker_threads');
const { solve } = require('./solver');

try {
  const result = solve(workerData.input, { ...workerData.options, onProgress: (p) => parentPort.postMessage({ progress: p }) });
  parentPort.postMessage({ result });
} catch (e) {
  parentPort.postMessage({ error: e.message });
}
