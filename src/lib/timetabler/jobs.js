'use strict';
/**
 * Timetables being made. One at a time: a second one waits its turn.
 *   solve(input, options) → { job_id }        getJob(id) → { status, progress, result } or null when Wren has restarted since        cancelJob(id)
 * status: waiting | running | done | infeasible | cancelled | error
 * Every finished timetable is counted again by check.js before anybody sees it. One with a clash in it is an error, never a result.
 */
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { check } = require('./check');

const jobs = new Map(), waiting = [];
let running = null;
const KEEP_MS = 60 * 60 * 1000, LIMIT_MS = 5 * 60 * 1000;

function solve(input, options = {}) {
  const job = { id: crypto.randomUUID(), status: 'waiting', progress: null, result: null, input, options, made: Date.now() };
  for (const [id, j] of jobs) if (j.ended && Date.now() - j.ended > KEEP_MS) jobs.delete(id);
  jobs.set(job.id, job); waiting.push(job); next();
  return { job_id: job.id };
}

function next() {
  if (running) return;
  const job = waiting.shift(); if (!job) return;
  running = job; job.status = 'running'; job.started = Date.now();
  const w = job.worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: { input: job.input, options: job.options }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
  const timer = setTimeout(() => end(job, 'error', { error: 'It took more than five minutes, so it was stopped.' }), LIMIT_MS); timer.unref();
  job.stop = () => { clearTimeout(timer); w.removeAllListeners(); w.on('error', () => {}); w.terminate(); };
  w.on('message', (m) => {
    if (m.progress) { job.progress = m.progress; return; }
    if (m.error) return end(job, 'error', { error: m.error });
    const r = m.result, placed = r.assignments || r.partial_assignments || [], marked = check(job.input, placed);
    if (marked.faults.length) { console.error('[timetabler] refused its own timetable:', marked.faults.length, 'clashes'); return end(job, 'error', { error: `The timetable came out with ${marked.faults.length} clash${marked.faults.length === 1 ? '' : 'es'} in it, so it was thrown away. Please try again.` }); }
    r.checked = marked.counts;
    end(job, r.success ? 'done' : 'infeasible', r);
  });
  w.on('error', (e) => end(job, 'error', { error: e.message }));
  w.on('exit', (code) => { if (!job.ended) end(job, 'error', { error: `The timetabler stopped early (${code}).` }); });
}

function end(job, status, result) {
  if (job.ended) return;
  job.ended = Date.now(); job.status = status; job.result = result; job.input = null;
  if (job.stop) job.stop();
  if (running === job) running = null;
  setImmediate(next);
}

function getJob(id) { const j = jobs.get(id); return j ? { status: j.status, progress: j.progress, result: j.result, ahead: waiting.indexOf(j) + (running ? 1 : 0) } : null; }

function cancelJob(id) {
  const j = jobs.get(id); if (!j || j.ended) return false;
  const i = waiting.indexOf(j); if (i >= 0) waiting.splice(i, 1);
  end(j, 'cancelled', null); return true;
}

module.exports = { solve, getJob, cancelJob };
