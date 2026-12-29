'use strict';
/**
 * ai-activity.js — 24 Dec 2026. "Is somebody using the model right now?"
 *
 * The nursery has one local model. The board's assistant is a guest on it: while a person is waiting for Ask Wren, or James is on a call,
 * it stops. This file keeps two numbers in memory (how many such requests are open, and when the last one was) and nothing else: no
 * words, no person, no table. Calls are read from the call logs by their start and end times only.
 */
const PEOPLE = /^\/api\/(ask-wren|assistant|assistant-browser|assistant-decide|ask-history|wren-chat|finance-ai|ai|ai-helper|brain|redraft|policies-ai|vapi|vapi-actions|absence-line\/(james|vapi)|task-board\/\d+\/help)(\/|$|\?)/;
const LABEL = (p) => (/vapi|james/.test(p) ? 'James is on a call' : 'somebody is using Ask Wren');
const HOLD_MS = 20 * 60 * 1000;   // a request that never closed is forgotten after this
let open = new Map(), seq = 0, last = { at: 0, what: null };

function middleware(req, res, next) {
  try {
    const p = req.path || '';
    if (req.method !== 'POST' || !PEOPLE.test(p)) return next();
    const internal = req.headers['x-wren-internal'] && !/vapi|james/.test(p);   // a night job is not a person
    if (internal) return next();
    const id = ++seq, what = LABEL(p);
    open.set(id, { at: Date.now(), what });
    last = { at: Date.now(), what };
    const end = () => { if (open.delete(id)) last = { at: Date.now(), what }; };
    res.on('finish', end); res.on('close', end);
  } catch (_) { /* never in the way of the request */ }
  next();
}

/** @returns {Promise<{busy:boolean, why:string|null}>} */
async function busy(db, { quietMinutes = 3, now = Date.now() } = {}) {
  for (const [id, o] of open) { if (now - o.at > HOLD_MS) open.delete(id); }
  if (open.size) return { busy: true, why: [...open.values()][0].what };
  if (last.at && now - last.at < quietMinutes * 60000) return { busy: true, why: last.what + ' (a moment ago)' };
  if (db) {
    for (const t of ['vapi_calls', 'phone_calls']) {
      try {
        const { rows: [r] } = await db.query(`SELECT count(*)::int AS n FROM ${t} WHERE started_at BETWEEN now() - interval '20 minutes' AND now() + interval '1 minute' AND ended_at IS NULL`);
        if (r && r.n) return { busy: true, why: 'a phone call is on' };
      } catch (_) { /* no such table on this edition */ }
    }
  }
  return { busy: false, why: null };
}
const _reset = () => { open = new Map(); last = { at: 0, what: null }; };
module.exports = { middleware, busy, PEOPLE, _reset };
