'use strict';
// The engine room: shown, not pressed. What the machine reports comes from the host collector (scripts/wren-it/collect.py), read out of it_checks.
const fs = require('fs');
const path = require('path');
const checks = require('../../lib/it/checks');
const access = require('../../it/access');
const INVENTORY = path.join(__dirname, '../../../scripts/secrets/inventory.yml');
const MODES = ['off', 'window', 'always'];

/** Pure: only these fields of the key list ever leave the server, and none of them can hold a value. */
function keyRow(s, st) {
  const last = st && st.last_changed ? String(st.last_changed).slice(0, 10) : s.rotated ? (s.rotated instanceof Date ? s.rotated.toISOString() : String(s.rotated)).slice(0, 10) : null;
  const days = last && /^\d{4}-\d{2}-\d{2}$/.test(last) ? Math.floor((Date.now() - Date.parse(last)) / 86400000) : null;
  return { id: String(s.id), title: String(s.title || s.id), kind: s.type === 'provider' ? 'From a supplier' : 'Made by us', last_changed: days == null ? null : last, days, copies_agree: st ? st.copies_agree : null, due: days == null ? 'Date not known' : days > 365 ? 'Over a year old' : days > 330 ? 'Due soon' : 'In date' };
}

module.exports = (r, { h, did, adminOnly, stop, txt }) => {
  const safe = db => (sql, args) => db.query(sql, args).then(x => x.rows).catch(e => { if (['42P01', '42703'].includes(e.code)) return []; throw e; });
  const host = async (db, key) => { const c = await checks.one(db, key); return c ? { status: c.status, summary: c.summary, at: c.checked_at, stale: c.stale, ...c.detail } : null; };
  const NONE = 'The machine has not reported yet. The collector (scripts/wren-it/collect.py) sends this every ten minutes once it is installed.';

  r.get('/system', h(async (req, res, db) => {
    const all = (await checks.all(db)).checks, pick = k => { const c = all.find(x => x.key === k); return c ? { status: c.status, summary: c.summary } : { status: 'unknown', summary: 'Not reported yet.' }; };
    return { cards: [
      { id: 'assistant', title: 'Hermes and its bots', ...pick('hermes') }, { id: 'models', title: 'AI models', ...pick('ai_box') }, { id: 'jobs', title: 'Scheduled jobs', ...pick('jobs') },
      { id: 'connections', title: 'Connections', ...pick('connections') }, { id: 'keys', title: 'Keys', ...pick('keys_age') }, { id: 'modules', title: 'Modules', status: 'ok', summary: 'What is switched on.' },
      { id: 'updates', title: 'Updates and going back', ...pick('containers') }, { id: 'logs', title: 'Logs', ...pick('logs') } ] };
  }));
  r.get('/system/assistant', h(async (req, res, db) => ({ host: await host(db, 'hermes'), none: NONE })));
  r.get('/system/models', h(async (req, res, db) => {
    const AI = require('../../lib/ai-models'), box = await host(db, 'ai_box');
    const purposes = Object.keys(AI.PURPOSES || {}).map(p => { let m = null; try { m = AI.modelFor(p); } catch { /* unknown */ } return { purpose: p, what: String((AI.PURPOSES[p] || {}).what || (AI.PURPOSES[p] || {}).label || '').slice(0, 120), model: m, context: (() => { try { return AI.ctxFor(m); } catch { return null; } })() }; });
    const tests = await safe(db)(`SELECT DISTINCT ON (model, kind) model, kind, created_at FROM local_model_tests ORDER BY model, kind, created_at DESC LIMIT 20`);
    return { box, purposes, tests };
  }));
  r.get('/system/jobs', h(async (req, res, db) => ({ host: await host(db, 'jobs'), workflows: await host(db, 'workflows'), none: NONE })));
  r.get('/system/connections', h(async (req, res, db) => {
    const env = (...n) => n.some(x => process.env[x]), keys = (await safe(db)(`SELECT key FROM settings WHERE value IS NOT NULL AND value <> ''`)).map(x => x.key), set = rx => keys.some(k => rx.test(k));
    const xero = await safe(db)(`SELECT max(finished_at) AS at FROM xero_txn_sync_runs`), bank = await safe(db)(`SELECT max(last_synced_at) AS at FROM open_banking_connections`);
    const C = [['Email', 'Sends and reads the nursery’s mail', env('GOOGLE_SA_KEY', 'GOOGLE_SA_KEY_PATH', 'GOOGLE_SA_KEY_JSON')], ['Xero', 'Accounts', env('XERO_CLIENT_ID') || set(/^xero_/), xero[0] && xero[0].at], ['Bank', 'Reads payments in', env('TRUELAYER_CLIENT_ID') || set(/^truelayer_|^open_banking/), bank[0] && bank[0].at], ['Card payments', 'Stripe', env('STRIPE_SECRET_KEY')], ['Direct Debit', 'GoCardless', env('GOCARDLESS_ACCESS_TOKEN', 'GOCARDLESS_TOKEN')], ['Phone lines', 'Twilio', env('TWILIO_ACCOUNT_SID') || set(/^twilio_/)], ['Phone assistant', 'Answers calls', env('VAPI_API_KEY')], ['BrightHR', 'Staff records', env('BRIGHTHR_CLIENT_ID')], ['Workflows', 'n8n', env('N8N_HUB_API_KEY', 'N8N_HUB_URL', 'N8N_URL')], ['AI box', 'Local models', env('OLLAMA_HOST', 'OLLAMA_URL')], ['Phone alerts', 'Browser notifications', env('VAPID_PUBLIC_KEY')], ['Wren ID', 'Passkeys and apps', env('OIDC_CLIENT_ID', 'AUTHENTIK_CLIENT_ID') || set(/^oidc_/)]];
    return { list: C.map(([name, what, on, at]) => ({ name, what, on: !!on, last: at || null })), host: await host(db, 'connections'), note: '“Set up” means Wren holds what it needs to connect. The values are never shown.' };
  }));
  r.get('/system/keys', h(async (req, res, db) => {
    let doc; try { doc = require('js-yaml').load(fs.readFileSync(INVENTORY, 'utf8')); } catch { return { list: [], why: 'The key list is not on this machine.' }; }
    const st = new Map((await safe(db)('SELECT secret_id, last_changed, copies_agree, checked_at FROM secret_key_status')).map(x => [x.secret_id, x]));
    return { list: (doc.secrets || []).map(s => keyRow(s, st.get(s.id))).sort((a, b) => (b.days == null ? 1e6 : b.days) - (a.days == null ? 1e6 : a.days)), note: 'Names and dates only. Wren IT never has the values.' };
  }));
  r.get('/system/modules', h(async (req, res, db) => ({ list: await safe(db)('SELECT key, is_enabled AS on, enabled_at AS at FROM feature_flags ORDER BY is_enabled DESC, key'), note: 'Shown here, changed in Roost → Settings.' })));
  r.get('/system/updates', h(async (req, res, db) => ({ build: require('../../lib/build-info').buildInfo(), host: await host(db, 'containers'), notes: await safe(db)('SELECT title, published_at AS at FROM wren_updates WHERE published_at IS NOT NULL AND archived_at IS NULL ORDER BY published_at DESC LIMIT 12'), none: NONE })));
  r.get('/system/logs', h(async (req, res, db) => ({ host: await host(db, 'logs'), none: NONE })));

  // ── settings of Wren IT itself ─────────────────────────────────────────────
  const KEYS = ['it_support_access', 'it_portal_moved', 'it_portal_url', 'it_public_host', 'it_network_apply'];
  const shown = async db => {
    const s = Object.fromEntries((await db.query('SELECT key, value FROM settings WHERE key = ANY($1::text[])', [KEYS])).rows.map(x => [x.key, x.value]));
    let a = {}; try { a = JSON.parse(s.it_support_access || '{}'); } catch { /* shut */ }
    const people = (await db.query(`SELECT id, first_name || ' ' || left(COALESCE(last_name, ''), 1) AS name, COALESCE(totp_verified, false) AS second_step, last_login_at FROM staff WHERE role = 'it_support' AND is_active ORDER BY id`)).rows;
    const admins = (await db.query(`SELECT s.id, COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || left(COALESCE(s.last_name, ''), 1) AS name, COALESCE(s.totp_verified, false) AS second_step FROM staff s WHERE s.is_active AND s.role NOT IN ('parent', 'it_support') ORDER BY s.id`)).rows;
    const may = []; for (const p of admins) if ((await access.accessFor(p.id)).level === 'admin') may.push(p);
    const uses = (await db.query(`SELECT actor_id, count(*)::int AS n, max(occurred_at) AS at FROM audit_log WHERE action = 'it_support_sign_in' AND occurred_at > now() - interval '90 days' GROUP BY 1`)).rows;
    return { support: { mode: MODES.includes(a.mode) ? a.mode : 'off', until: a.until || null, open: access.supportOpen(a) }, support_people: people.map(p => ({ ...p, ...(uses.find(u => Number(u.actor_id) === p.id) || { n: 0, at: null }) })), admins: may, moved: access.isOn(s.it_portal_moved), url: s.it_portal_url || '', public_host: access.isOn(s.it_public_host), network_apply: access.isOn(s.it_network_apply) };
  };
  const put = (db, key, value, by) => db.query(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = now()`, [key, value, by]);
  r.get('/settings', adminOnly, h((req, res, db) => shown(db)));
  r.put('/settings/support', adminOnly, h(async (req, res, db) => {
    const b = req.body || {}, mode = MODES.includes(b.mode) ? b.mode : stop(400, 'Open for a time, always, or off.');
    const hours = Number(b.hours); if (mode === 'window' && !(hours >= 1 && hours <= 72)) stop(400, 'Open it for 1 to 72 hours.');
    const until = mode === 'window' ? new Date(Date.now() + hours * 3600000).toISOString() : null;
    await put(db, 'it_support_access', JSON.stringify({ mode, ...(until ? { until } : {}) }), req.it.person.id); access.forget();
    did(req, mode === 'off' ? 'it_support_closed' : 'it_support_opened', 'it_portal', null, { mode, until, why: txt(b.why, 200) || null });
    return shown(db);
  }));
  r.put('/settings/switch', adminOnly, h(async (req, res, db) => {
    const b = req.body || {}, on = b.on === true;
    if (b.key === 'it_portal_url') { const u = txt(b.value, 200); if (u && !/^https?:\/\/[a-z0-9.-]+(:\d{2,5})?\/?$/i.test(u)) stop(400, 'Write the whole address, like https://it.example.co.uk'); await put(db, b.key, u, req.it.person.id); }
    else if (b.key === 'it_portal_moved') { if (on && !(await access.setting('it_portal_url'))) stop(422, 'First write down the address of Wren IT, so the link in Roost works.'); await put(db, b.key, String(on), req.it.person.id); }
    else if (b.key === 'it_public_host') await put(db, b.key, String(on), req.it.person.id);
    else if (b.key === 'it_network_apply') { const dns = await checks.one(db, 'dns_box'); if (on && !(dns && !dns.stale && dns.detail && dns.detail.handing_out_addresses === true)) stop(422, 'Not yet. Approved changes stay held until the nursery uses its own DNS box.'); await put(db, b.key, String(on), req.it.person.id); }
    else stop(400, 'That is not a switch here.');
    did(req, 'update', 'settings', b.key, { on: b.key === 'it_portal_url' ? null : on });
    return shown(db);
  }));
};
module.exports.keyRow = keyRow;
