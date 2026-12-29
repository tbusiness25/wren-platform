'use strict';
/* Task 773 (25 Dec 2026): nobody outside gets the database's or the program's own words.
 *
 * err500-20261031 in server-unified.js already swaps the `error` line of a 5xx answer, but it sits after the public
 * routes (enquiry, viewings, onboarding …) and looks at that one line only. This one sits first and also covers:
 *   • `detail`, `details`, `message`, `hint`, `reason` beside it, and plain-text answers (exports, slide packs);
 *   • a 4xx answer, but only when the text can be nothing else than Postgres (our own "what to fix" lines are untouched);
 *   • an error no route caught: Express answered with a page listing files and line numbers, to anybody who sent a
 *     broken request to the sign-in address.
 * The real text goes to the log with the reference the person sees. Values Postgres quotes ("Key (email)=(…)") do not.
 */
const crypto = require('crypto');

const INTERNAL = /syntax for type|does not exist|violates|duplicate key|relation "|column "|ECONNREFUSED|ETIMEDOUT|ENOENT|EACCES|Cannot read prop|is not a function|is not defined|undefined \(reading|unexpected token|null value in column|out of range|too long for type|permission denied for|timeout exceeded|syntax error at or near|current transaction is aborted|^Key \(|\n\s+at /i;
// Words only Postgres uses: safe to swap in an answer of any kind that is not a success.
const POSTGRES = /invalid input syntax for type|violates (?:foreign key|unique|check|not-null|exclusion|row-level)|duplicate key value violates|relation "[^"]*" (?:does not|already) exist|column \S+ (?:of relation \S+ )?does not exist|null value in column "|operator does not exist:|value too long for type|syntax error at or near|permission denied for (?:table|schema|relation|sequence)|current transaction is aborted|^Key \([^)]*\)=\(/i;
const FIELDS = ['error', 'detail', 'details', 'message', 'hint', 'reason'];

const tell = (status, ref) => status >= 500 ? `Something went wrong on our side (ref ${ref}).` : `That could not be done: something in it was not as expected (ref ${ref}).`;
const forLog = (t) => String(t).replace(/=\([^)]*\)/g, '=(…)').replace(/(for type [\w ]+): ".*"/, '$1: "…"').split('\n')[0].slice(0, 400);
const note = (req, status, text, had) => { const ref = /^[0-9a-f]{8}$/.test(had || '') ? had : crypto.randomBytes(4).toString('hex'); console.error(`[err${status} ${ref}] ${req.method} ${String(req.originalUrl || '').split('?')[0]}: ${forLog(text)}`); return ref; };
const raw = (status, t) => typeof t === 'string' && (status >= 500 ? INTERNAL : POSTGRES).test(t);

/** Put this before every router. */
function plainErrors(req, res, next) {
  const json = res.json.bind(res), send = res.send.bind(res);
  res.json = (body) => {
    const s = res.statusCode;
    if (s < 400 || !body || typeof body !== 'object' || Array.isArray(body)) return json(body);
    const bad = FIELDS.filter((k) => raw(s, body[k])); if (!bad.length && !body.stack) return json(body);
    const out = Object.assign({}, body); delete out.stack;
    if (bad.length) { const ref = note(req, s, body[bad[0]], body.ref); for (const k of bad) delete out[k]; if (typeof out.error !== 'string') out.error = tell(s, ref); out.ref = ref; }
    return json(out);
  };
  res.send = (body) => {
    const s = res.statusCode;
    if (s >= 400 && typeof body === 'string' && !/json/i.test(String(res.getHeader('Content-Type') || '')) && raw(s, body)) { const ref = note(req, s, body); res.type('text/plain'); return send(tell(s, ref)); }
    return send(body);
  };
  next();
}

/** Put this after every router: an error nobody caught. */
function lastResort(err, req, res, next) {
  if (res.headersSent) return next(err);
  const s = err && (err.status || err.statusCode) >= 400 && (err.status || err.statusCode) < 600 ? (err.status || err.statusCode) : 500;
  const ref = note(req, s, (err && err.message) || err);
  const said = err && err.type === 'entity.too.large' ? 'That is too big to send.' : tell(s, ref);
  res.status(s);
  if (/^\/api\//.test(req.path || '') || /json/i.test(String(req.headers.accept || '')) || req.method !== 'GET') return res.json({ error: said, ref });
  return res.type('text/plain').send(said);
}
module.exports = { plainErrors, lastResort };
