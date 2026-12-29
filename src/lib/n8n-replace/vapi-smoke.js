'use strict';
// b792 — the n8n "Vapi Pipeline Smoke Test": send one made-up end-of-call event through Wren's own
// public-facing route, check it was written, remove that one row, compare Vapi's 24h count with ours,
// record a vapi_pipeline_health row and alert only if something is wrong.
const S = require('./switches');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(db, opts = {}) {
  if (!(await S.isOn(db, 'vapi_events'))) return { skipped: 'vapi_events is not on (n8n still runs its own test)' };
  const doFetch = opts.fetch || fetch;
  const base = opts.base || `http://127.0.0.1:${process.env.PORT || 3000}`;
  const now = new Date();
  const id = 'smoke-test-' + now.toISOString().slice(0, 19).replace(/:/g, '-') + 'Z';
  const { rows: [st] } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE started_at > now() - interval '24 hours')::int AS d24
       FROM vapi_calls WHERE id NOT LIKE 'smoke-test-%' AND id NOT LIKE 'test-%'`);

  let vapi = -1, vapiError = null;
  try {
    const since = encodeURIComponent(new Date(now.getTime() - 86400000).toISOString());
    const r = await doFetch(`https://api.vapi.ai/call?limit=100&createdAtGt=${since}`,
      { headers: { Authorization: `Bearer ${process.env.VAPI_API_KEY || ''}` }, signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (Array.isArray(j)) vapi = j.length; else vapiError = `Vapi list: HTTP ${r.status}`;
  } catch (e) { vapiError = `Vapi list: ${e.message}`.slice(0, 200); }

  let passed = false;
  try {
    await doFetch(`${base}/api/vapi/screen-events`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', 'x-vapi-secret': process.env.VAPI_WEBHOOK_SECRET || '' },
      body: JSON.stringify({ message: { type: 'end-of-call-report',
        call: { id, startedAt: new Date(now.getTime() - 300000).toISOString(), endedAt: now.toISOString(), duration: 60,
          customer: { number: '+447700900001' } },
        endedReason: 'smoke-test', analysis: { summary: 'Synthetic smoke test' }, artifact: { transcript: '[smoke test]' } } }),
    });
    for (let i = 0; i < 20 && !passed; i++) {
      passed = (await db.query('SELECT 1 FROM vapi_calls WHERE id = $1', [id])).rowCount === 1;
      if (!passed) await sleep(opts.pollMs ?? 500);
    }
  } catch (e) { console.error('[n8n-replace] smoke event failed:', e.message); }
  await db.query('DELETE FROM vapi_calls WHERE id = $1', [id]);   // only the row this run made

  const drift = vapi >= 0 ? Math.max(0, vapi - st.d24) : 0;
  const alerted = drift > 0 || !passed;
  await db.query(
    `INSERT INTO vapi_pipeline_health (vapi_calls_24h, db_calls_24h, drift, synthetic_event_passed, synthetic_event_error, alerted)
     VALUES ($1,$2,$3,$4,$5,$6)`, [Math.max(vapi, 0), st.d24, drift, passed, vapiError, alerted]);
  if (drift > 0) await S.alert(`Phone check: Vapi has ${vapi} calls in 24h, Wren has ${st.d24}. ${drift} missing.`, '/vapi-actions.html');
  if (!passed) await S.alert('Phone check FAILED: a test call event was not written. Real calls are likely being lost.', '/vapi-actions.html');
  return { passed, drift, vapi, db: st.d24, alerted };
}
module.exports = { run };
