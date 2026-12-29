'use strict';
/**
 * security-keys.js — b695 + b718. Roost → Security keys. Staff 1 only, Roost only.
 *
 * What it can say comes from two places, neither of which holds a value:
 *   scripts/secrets/inventory.yml      names, places, consumers, risk (in the image)
 *   ladn.secret_key_status             dates and flags, written by `wren-secrets publish`
 * It reads no env file and no process.env value, writes none, and runs nothing: secrets
 * never pass through a browser.
 *
 * b718: "Rotate" here only ASKS. It writes a row in ladn.secret_rotation_requests; the host
 * runner (scripts/secrets/rotation-runner.sh) applies its own rules, sends a one-time code to
 * the owner's phone, checks it itself and runs the CLI. The one thing the browser sends that
 * matters is that 6-digit code, which this router stores for the runner and never returns.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const yaml = require('js-yaml');
const authenticate = require('../middleware/auth');
const { getPool } = require('../db/pool');
const keyRoots = require('../lib/key-roots');
const rules = require('../lib/rotation-rules');

const router = express.Router();
const INVENTORY = path.join(__dirname, '..', '..', 'scripts', 'secrets', 'inventory.yml');
const CLI = '/app/scripts/secrets/wren-secrets';

function ownerOnRoost(req, res, next) {
  if ((req._portal || null) !== 'admin') return res.status(403).json({ error: 'forbidden_portal', message: 'Security keys is on Roost only.' });
  if (!req.user || Number(req.user.id) !== 1 || req.user.vas || req.user.role === 'parent') {
    return res.status(403).json({ error: 'forbidden_role', message: 'Only the owner can see this page.' });
  }
  next();
}
const text = (v) => v === undefined || v === null ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

/** A fixed list of fields: nothing else in the inventory can reach the response. */
function present(s, status) {
  const manual = s.method === 'manual';
  const commands = manual ? [`${CLI} plan ${s.id}`] : [`${CLI} plan ${s.id}`, `${CLI} rotate ${s.id} --target dev --dry-run`, `${CLI} rotate ${s.id} --yes`];
  return {
    id: s.id, title: text(s.title), type: s.type, method: s.method, risk: s.risk, order: s.order, alone: !!s.alone,
    where: (s.locations || []).map(l => l.var ? `${l.file}  ${l.var}` : l.file),
    consumers: s.consumers || [],
    depends_on: (s.depends_on_value || []).map(text),
    provider_steps: (s.provider_steps || []).map(text),
    notes: text(s.notes), overdue: text(s.overdue),
    last_changed: status ? status.last_changed : text(s.rotated),
    last_changed_source: status ? status.changed_source : 'inventory',
    flags: status && status.flags ? status.flags.split(', ') : (s.overdue ? ['OVERDUE'] : []),
    copies_agree: status ? status.copies_agree : null,
    by_hand: manual, commands,
  };
}

// b718 ── what the page needs to draw the buttons ────────────────────────────
const RUNNER_STALE_MS = 60000;
const PUBLIC_COLS = 'id, kind, key_id, run_now, requested_at, status, channels, code_expires_at, attempts, plan, steps, message, confirmed_at, finished_at';
const ACTIVE = ['new', 'awaiting_code', 'running'];
const missing = (e) => e && e.code === '42P01';
const loadInventory = () => yaml.load(fs.readFileSync(INVENTORY, 'utf8'));
function separatedNow() {
  const roots = keyRoots.describe();
  return roots.at_rest_write_root === 'WREN_ENCRYPTION_KEY' && Object.values(roots.pinned).every(Boolean);
}
async function rotationState() {
  const out = { ready: false, runner: { alive: false, ledger_ready: false, halted: null, seen_at: null }, requests: [], tried: new Map(), done: new Map() };
  try {
    const db = getPool();
    const r = (await db.query('SELECT seen_at, ledger_ready, halted, now() AS at FROM secret_rotation_runner WHERE id=1')).rows[0];
    if (r) out.runner = { alive: r.at - r.seen_at < RUNNER_STALE_MS, ledger_ready: r.ledger_ready, halted: r.halted, seen_at: r.seen_at };
    out.requests = (await db.query(`SELECT ${PUBLIC_COLS} FROM secret_rotation_requests ORDER BY id DESC LIMIT 8`)).rows;
    const recent = (await db.query("SELECT steps FROM secret_rotation_requests WHERE confirmed_at > now() - interval '400 days' ORDER BY id")).rows;
    for (const row of recent) for (const s of row.steps || []) {
      if (!s.finished_at || s.status === 'refused') continue;
      out.tried.set(s.id, s.finished_at);
      if (s.status === 'done') out.done.set(s.id, s.finished_at);
    }
    out.ready = true;
  } catch (e) { if (!missing(e)) throw e; }
  return out;
}
/** last changed, whether it has been rotated since the inventory's warning, due, cool-down. */
function standing(s, status, rot) {
  let last = status ? status.last_changed : text(s.rotated);
  let source = status ? status.changed_source : 'inventory';
  const done = rot.done.get(s.id);
  if (done && !(rules.ageDays(last) !== null && last.slice(0, 10) > done.slice(0, 10))) { last = done.slice(0, 10); source = 'rotated from this page'; }
  const rotatedSince = !!done || source === 'ledger';
  const cooling = rules.cooldownUntil(rot.tried.get(s.id));
  return { last, source, rotatedSince, due: rules.isDue(s, last, rotatedSince), cooling: cooling ? new Date(cooling).toISOString() : null };
}
function rotationFields(s, status, rot, separated, position) {
  const st = standing(s, status, rot);
  const age = rules.ageDays(st.last);
  let flags = status && status.flags ? status.flags.split(', ') : (s.overdue ? ['OVERDUE'] : []);
  if (st.rotatedSince) flags = flags.filter(f => f !== 'OVERDUE' && !(f === 'OVER 12 MONTHS' && !st.due));
  const button = rules.canButton(s);
  let blocked = null;
  if (button && st.cooling) blocked = 'cooldown';
  else if (button && rules.ROOTS.includes(s.id) && !separated) blocked = 'separate_first';
  return {
    position, flags, last_changed: st.last, last_changed_source: st.source, age_days: age, due: st.due,
    state: st.due ? 'Due' : age === null ? 'Date unknown' : 'In date',
    urgent: st.rotatedSince ? null : text(s.urgent), overdue: st.rotatedSince ? null : text(s.overdue),
    button, blocked, why_no_button: rules.whyNoButton(s), cooling_until: st.cooling, root: rules.ROOTS.includes(s.id),
  };
}

router.get('/', authenticate, ownerOnRoost, async (req, res) => {
  try {
    const doc = yaml.load(fs.readFileSync(INVENTORY, 'utf8'));
    let rows = []; let published = true;
    try {
      ({ rows } = await getPool().query('SELECT secret_id, last_changed, changed_source, copies_agree, flags, checked_at FROM secret_key_status'));
    } catch (e) { if (e.code !== '42P01') throw e; published = false; }
    const by = new Map(rows.map(r => [r.secret_id, r]));
    const checked = rows.reduce((m, r) => (!m || r.checked_at > m ? r.checked_at : m), null);
    const separated = separatedNow();
    const rot = await rotationState();
    const ordered = [...doc.secrets].sort((a, b) => a.order - b.order);
    const secrets = ordered.map((s, i) => ({ ...present(s, by.get(s.id)), ...rotationFields(s, by.get(s.id), rot, separated, i + 1) }));
    const sepCooling = rules.cooldownUntil(rot.tried.get('separate'));
    const batch = rules.dueList(doc.secrets, {
      separated,
      due: (s) => standing(s, by.get(s.id), rot).due,
      cooling: (id) => id === 'separate' ? !!sepCooling : !!rules.cooldownUntil(rot.tried.get(id)),
    });
    res.set('Cache-Control', 'no-store');
    res.json({
      published: published && rows.length > 0, checked_at: checked,
      separated,
      cli: CLI,
      secrets,
      rotation: {
        ready: rot.ready, runner: rot.runner, window_open: rules.inWindow(), window_text: rules.WINDOW_TEXT,
        batch, active: rot.requests.find(r => ACTIVE.includes(r.status)) || null, recent: rot.requests,
      },
    });
  } catch (e) {
    console.error('security-keys:', e.message);
    res.status(500).json({ error: 'Could not read the key inventory' });
  }
});

// b718 ── asking, confirming, cancelling. Nothing here changes a key. ────────
const NOT_READY = { error: 'not_ready', message: 'Rotation from this page is not switched on yet (the b718 table is missing).' };
const no = (res, error, message) => res.status(409).json({ error, message });
function failed(res, e) {
  if (missing(e)) return res.status(503).json(NOT_READY);
  console.error('security-keys:', e.message);
  return res.status(500).json({ error: 'server_error', message: 'That did not work. Nothing was changed.' });
}
const idOf = (req) => (/^\d{1,9}$/.test(req.params.id) ? Number(req.params.id) : 0);

router.get('/requests/:id', authenticate, ownerOnRoost, async (req, res) => {
  try {
    const { rows } = await getPool().query(`SELECT ${PUBLIC_COLS} FROM secret_rotation_requests WHERE id=$1`, [idOf(req)]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found', message: 'No such request.' });
    res.set('Cache-Control', 'no-store');
    res.json({ request: rows[0] });
  } catch (e) { failed(res, e); }
});

router.post('/requests', authenticate, ownerOnRoost, async (req, res) => {
  try {
    const body = req.body || {};
    const kind = ['key', 'separate', 'all_due'].includes(body.kind) ? body.kind : null;
    if (!kind) return res.status(400).json({ error: 'bad_request', message: 'Say what to rotate.' });
    const runNow = body.run_now === true;
    const rot = await rotationState();
    if (!rot.ready) return res.status(503).json(NOT_READY);
    if (!rot.runner.alive) return no(res, 'runner_off', 'The runner on wren-server is not answering, so nothing can be rotated.');
    if (rot.runner.halted) return no(res, 'runner_halted', 'The runner has stopped itself: ' + rot.runner.halted);
    if (!rot.runner.ledger_ready) return no(res, 'no_ledger', 'There is nowhere to keep a copy of a new value yet. Run `wren-secrets ledger-init` once on wren-server.');
    if (!runNow && !rules.inWindow()) return no(res, 'outside_hours', `Rotations run ${rules.WINDOW_TEXT}. Tick "run now" to do it anyway.`);
    const separated = separatedNow();
    let keyId = null;
    if (kind === 'key') {
      const s = loadInventory().secrets.find(x => x.id === body.key_id);
      if (!s) return res.status(404).json({ error: 'not_found', message: 'There is no key with that name.' });
      if (!rules.canButton(s)) return no(res, 'by_hand', rules.whyNoButton(s));
      if (rules.ROOTS.includes(s.id) && !separated) return no(res, 'separate_first', 'This is a key root. Separate the keys first; a root is never rotated in place.');
      if (rules.cooldownUntil(rot.tried.get(s.id))) return no(res, 'cooldown', 'This key was changed or tried in the last 24 hours.');
      keyId = s.id;
    }
    if (kind === 'separate') {
      if (separated) return no(res, 'already_separated', 'The keys are already separated.');
      if (rules.cooldownUntil(rot.tried.get('separate'))) return no(res, 'cooldown', 'Separation was tried in the last 24 hours.');
    }
    try {
      const { rows } = await getPool().query(
        `INSERT INTO secret_rotation_requests (kind, key_id, run_now, requested_by) VALUES ($1,$2,$3,$4) RETURNING ${PUBLIC_COLS}`,
        [kind, keyId, runNow, Number(req.user.id)]);
      res.status(201).json({ request: rows[0] });
    } catch (e) {
      if (e.code === '23505') return no(res, 'one_at_a_time', 'Another rotation is already waiting or running. One at a time.');
      throw e;
    }
  } catch (e) { failed(res, e); }
});

router.post('/requests/:id/confirm', authenticate, ownerOnRoost, async (req, res) => {
  try {
    const code = String((req.body || {}).code || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'bad_code', message: 'The code is 6 digits.' });
    const { rows } = await getPool().query(
      `UPDATE secret_rotation_requests SET code_entry=$2, message=NULL, updated_at=now()
        WHERE id=$1 AND status='awaiting_code' AND code_expires_at > now() AND code_entry IS NULL RETURNING id`, [idOf(req), code]);
    if (!rows[0]) return no(res, 'not_waiting', 'That request is not waiting for a code (it may have expired).');
    res.status(202).json({ ok: true });
  } catch (e) { failed(res, e); }
});

router.post('/requests/:id/cancel', authenticate, ownerOnRoost, async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `UPDATE secret_rotation_requests SET status='cancelled', code_entry=NULL, message='Cancelled. Nothing was changed.', finished_at=now(), updated_at=now()
        WHERE id=$1 AND status IN ('new','awaiting_code') RETURNING id`, [idOf(req)]);
    if (!rows[0]) return no(res, 'too_late', 'It has started or already finished.');
    res.json({ ok: true });
  } catch (e) { failed(res, e); }
});

module.exports = router;
