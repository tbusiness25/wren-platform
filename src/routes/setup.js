'use strict';
/**
 * Wren — First-run Setup Wizard API  (prompt 67, 2026-07-04)
 *
 * Orchestration only. This route is UNAUTHENTICATED (it runs before any account
 * exists on a fresh instance) but SELF-GATED: every mutating endpoint refuses
 * once `settings.setup_complete = 'true'`. The edition server also gates the
 * `/setup` HTML page on the same flag.
 *
 * Reuse, don't rebuild:
 *   - settings table (key/value)                → all wizard answers
 *   - wren_settings key='modules' (JSONB)       → the SAME module-toggle store
 *                                                  read by it-settings.isModuleEnabled
 *   - settings key='phonics_scheme'             → the SAME key GET/PUT /api/phonics/scheme use
 *   - PHONICS_SCHEMES exported from phonics.js   → the canonical 14-scheme DfE list
 *   - framework_statements DISTINCT framework    → which overlay trackers are seeded
 *   - staff / rooms / children tables            → same columns as the authed routes
 *
 * The rich Tapestry/CTF/BrightHR importers stay behind auth in import-wizard.js
 * (System → Import Wizard, post-login). The wizard offers a simple CSV bootstrap
 * for the common first-run case and a "skip — import later" path for the rest.
 */

const express = require('express');
const router  = express.Router();
const bcrypt  = require('bcryptjs');
const { getPool } = require('../db/pool');

// Canonical phonics scheme list — reused from phonics.js (exported additively).
let PHONICS_SCHEMES = [];
try { PHONICS_SCHEMES = require('./phonics').PHONICS_SCHEMES || []; } catch (_) { PHONICS_SCHEMES = []; }

const EDITION   = (process.env.WREN_EDITION || '').toLowerCase();
const PG_SCHEMA = (process.env.PG_SCHEMA   || '').toLowerCase();

const MANAGER_ROLES = ['manager', 'deputy_manager', 'headteacher', 'admin', 'business_manager'];
const STEP_NAMES    = ['welcome', 'framework', 'phonics', 'staff', 'rooms', 'children', 'modules', 'review'];

function editionFamily() {
  // Explicit override (2026-07-09): a nursery on the 4-portal ht image (e.g.
  // Children's Corner) must get the EYFS wizard, not the school one.
  const fam = (process.env.WREN_EDITION_FAMILY || '').toLowerCase();
  if (['eyfs', 'primary', 'secondary'].includes(fam)) return fam;
  if (EDITION === 'secondary' || PG_SCHEMA.includes('secondary')) return 'secondary';
  if (EDITION === 'primary' || EDITION === 'ht' || PG_SCHEMA.includes('primary')) return 'primary';
  return 'eyfs'; // eyfs / ladn / demo_eyfs / nursery
}

// ── Statutory framework confirm-map + optional overlays (spec §2) ──────────────
const FRAMEWORK_MAP = {
  eyfs: {
    statutory: [
      { key: 'eyfs_statutory', label: 'EYFS Statutory Framework' },
      { key: 'elg',            label: 'Early Learning Goals (end-of-year assessment)' },
    ],
    overlays: [
      { key: 'development_matters',  label: 'Development Matters',                default: true  },
      { key: 'coel',                 label: 'Characteristics of Effective Learning', default: false },
      { key: 'leuven',               label: 'Leuven Wellbeing & Involvement',     default: false },
      { key: 'ecers_3',              label: 'ECERS-3 environment quality',        default: false },
      { key: 'iters_3',              label: 'ITERS-3 environment quality',        default: false },
      { key: 'send',                 label: 'SEND Code of Practice',              default: false },
    ],
  },
  primary: {
    statutory: [
      { key: 'national_curriculum', label: 'National Curriculum (KS1 & KS2)' },
      { key: 'eyfs_profile',        label: 'EYFS Profile (Reception)' },
    ],
    overlays: [
      { key: 'development_matters',  label: 'Development Matters (Reception)', default: true  },
      { key: 'send',                 label: 'SEND Code of Practice',          default: false },
    ],
  },
  secondary: {
    statutory: [
      { key: 'national_curriculum', label: 'National Curriculum (KS3 & KS4)' },
    ],
    overlays: [
      { key: 'send', label: 'SEND Code of Practice', default: false },
    ],
  },
};

// ── Optional modules (toggleable) + always-on statutory modules (locked) ───────
const OPTIONAL_MODULES = [
  { key: 'kitchen',     label: 'Kitchen & Food Safety (SFBB)' },
  { key: 'points',      label: 'Wren Points (rewards)' },
  { key: 'phonics',     label: 'Phonics Tracker' },
  { key: 'outings',     label: 'Outings & Trips' },
  { key: 'repairs',     label: 'Repairs & Maintenance' },
  { key: 'newsletters', label: 'Newsletters' },
  { key: 'surveys',     label: 'Parent Surveys' },
];
const LOCKED_MODULES = [
  { key: 'safeguarding', label: 'Safeguarding' },
  { key: 'incidents',    label: 'Incidents & Accidents' },
  { key: 'medicine',     label: 'Medicine' },
];

// ── settings helpers (schema resolved by the pool's search_path) ───────────────
async function getSetting(db, key) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key=$1', [key]);
  return rows[0] ? rows[0].value : null;
}
async function setSetting(db, key, value) {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=NOW()`,
    [key, value]
  );
}

// ── wren_settings key='modules' — the SAME toggle store it-settings uses ───────
async function ensureWrenSettings(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS wren_settings (
    key VARCHAR(100) PRIMARY KEY,
    value JSONB NOT NULL DEFAULT 'null'::jsonb,
    updated_at TIMESTAMPTZ DEFAULT NOW())`);
}
async function getModulesToggle(db) {
  await ensureWrenSettings(db);
  const { rows } = await db.query("SELECT value FROM wren_settings WHERE key='modules'");
  return (rows[0] && rows[0].value) || {};
}
async function setModulesToggle(db, obj) {
  await ensureWrenSettings(db);
  await db.query(
    `INSERT INTO wren_settings (key, value, updated_at) VALUES ('modules', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value=$1::jsonb, updated_at=NOW()`,
    [JSON.stringify(obj)]
  );
}

async function isComplete(db) {
  return String(await getSetting(db, 'setup_complete')).toLowerCase() === 'true';
}
async function managerCount(db) {
  const { rows } = await db.query(
    'SELECT COUNT(*)::int AS n FROM staff WHERE is_active=true AND role = ANY($1)', [MANAGER_ROLES]);
  return rows[0].n;
}
async function stepsDone(db) {
  const v = await getSetting(db, 'setup_steps_done');
  if (!v) return [];
  try { return JSON.parse(v); } catch { return []; }
}
async function markStep(db, name) {
  const done = await stepsDone(db);
  if (!done.includes(name)) done.push(name);
  await setSetting(db, 'setup_steps_done', JSON.stringify(done));
  return done;
}

// ── Gate: block all mutations once setup is complete ───────────────────────────
// b727 (10 Dec 2026): on a Wren box the wizard is also guarded by a SETUP CODE, shown on the box's own
// screen at first start (WREN_SETUP_CODE in the box's settings file, made on the box). Without it, anyone on
// the school network could claim a new box before the school does. No code set (every install before b727,
// and the demos) = no change. Ten wrong tries lock the wizard for ten minutes.
const SETUP_CODE = String(process.env.WREN_SETUP_CODE || '').trim();
const codeTries = { n: 0, until: 0 };
function codeOk(req) {
  if (!SETUP_CODE) return true;
  if (Date.now() < codeTries.until) return false;
  const given = Buffer.from(String(req.headers['x-setup-code'] || '').replace(/\s+/g, ''));
  const want = Buffer.from(SETUP_CODE);
  const ok = given.length === want.length && require('crypto').timingSafeEqual(given, want);
  if (ok) { codeTries.n = 0; return true; }
  if (given.length && ++codeTries.n >= 10) { codeTries.n = 0; codeTries.until = Date.now() + 10 * 60 * 1000; }
  return false;
}
// The machine steps exist only on a Wren box that has its setup code: with no code there would be nobody standing next to it.
const boxHere = () => !!SETUP_CODE && require('../lib/box').isBox();
const boxOnly = (req, res, next) => (boxHere() ? next() : res.status(404).json({ error: 'Not found' }));
function requireCode(req, res, next) {
  if (codeOk(req)) return next();
  res.status(401).json({ error: 'setup_code_required', locked: Date.now() < codeTries.until,
    message: Date.now() < codeTries.until ? 'Too many wrong codes. Wait ten minutes, then try again.' : 'Type the setup code shown on the box\'s screen.' });
}

async function requireIncomplete(req, res, next) {
  if (!codeOk(req)) return requireCode(req, res, next);
  try {
    if (await isComplete(getPool())) {
      return res.status(403).json({ error: 'setup_already_complete',
        message: 'Setup is already complete. Re-run individual sections from System.' });
    }
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

// ── GET /status — tells the wizard where to resume ─────────────────────────────
router.get('/status', async (req, res) => {
  try {
    const db = getPool();
    const fam = editionFamily();
    res.json({
      setup_complete: await isComplete(db),
      edition:        EDITION || 'unknown',
      edition_family: fam,
      schema:         PG_SCHEMA || null,
      setting_name:   await getSetting(db, 'setting_name'),
      steps_done:     await stepsDone(db),
      manager_count:  await managerCount(db),
      phonics_enabled: fam !== 'secondary',
      // b727: does the wizard need the code from the box's screen, and is this a Wren box at all
      code_required:  !!SETUP_CODE,
      code_ok:        codeOk(req),
      box:            boxHere(),
      setting_type:   await getSetting(db, 'setting_type'),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /frameworks — statutory (confirm-only) + available overlays ────────────
router.get('/frameworks', async (req, res) => {
  try {
    const db  = getPool();
    const fam = editionFamily();
    const map = FRAMEWORK_MAP[fam];
    let available = [];
    try {
      const { rows } = await db.query('SELECT DISTINCT framework FROM framework_statements');
      available = rows.map(r => r.framework);
    } catch (_) { available = []; }
    let selected = [];
    try { selected = JSON.parse(await getSetting(db, 'framework_overlays') || '[]'); } catch (_) {}
    const overlays = map.overlays.map(o => ({
      key: o.key,
      label: o.label,
      available: available.length === 0 ? true : available.includes(o.key),
      checked: selected.length ? selected.includes(o.key) : o.default,
    }));
    res.json({ edition_family: fam, statutory: map.statutory, overlays });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /phonics-schemes — reuse the canonical picker list + current value ─────
router.get('/phonics-schemes', async (req, res) => {
  try {
    const db = getPool();
    res.json({ scheme: await getSetting(db, 'phonics_scheme') || null, schemes: PHONICS_SCHEMES });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /modules — optional (with current enabled state) + locked always-on ────
router.get('/modules', async (req, res) => {
  try {
    const toggle = await getModulesToggle(getPool());
    const optional = OPTIONAL_MODULES.map(m => ({ key: m.key, label: m.label, enabled: toggle[m.key] !== false }));
    res.json({ optional, locked: LOCKED_MODULES });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /step/:name — persist a step's answers into settings ──────────────────
router.post('/step/:name', requireIncomplete, async (req, res) => {
  const name = String(req.params.name || '').toLowerCase();
  if (!STEP_NAMES.includes(name)) return res.status(400).json({ error: 'unknown_step' });
  const db = getPool();
  const b = req.body || {};
  try {
    if (name === 'welcome') {
      if (b.setting_name) await setSetting(db, 'setting_name', String(b.setting_name).slice(0, 200));
      if (b.timezone)     await setSetting(db, 'timezone', String(b.timezone).slice(0, 100));
      // b727: a school edition says whether it has a nursery class (the same words the box installer uses)
      if (['primary', 'school_nursery', 'nursery'].includes(b.setting_type)) await setSetting(db, 'setting_type', b.setting_type);
      if (b.term_dates)   await setSetting(db, 'term_dates',
        typeof b.term_dates === 'string' ? b.term_dates : JSON.stringify(b.term_dates));
      if (b.logo && String(b.logo).startsWith('data:image'))
        await setSetting(db, 'setup_logo', String(b.logo).slice(0, 2000000));
    } else if (name === 'framework') {
      const overlays = Array.isArray(b.overlays) ? b.overlays.map(String) : [];
      await setSetting(db, 'framework_overlays', JSON.stringify(overlays));
    } else if (name === 'phonics') {
      const scheme = String(b.scheme || '');
      if (scheme) {
        const valid = PHONICS_SCHEMES.length === 0 || PHONICS_SCHEMES.some(s => s.id === scheme);
        if (!valid) return res.status(400).json({ error: 'unknown_scheme' });
        await setSetting(db, 'phonics_scheme', scheme);
      }
    } else if (name === 'modules') {
      const sel = (b.modules && typeof b.modules === 'object') ? b.modules : {};
      const toggle = await getModulesToggle(db);
      OPTIONAL_MODULES.forEach(m => { toggle[m.key] = !!sel[m.key]; });
      LOCKED_MODULES.forEach(m => { toggle[m.key] = true; });   // statutory — always on
      await setModulesToggle(db, toggle);
      await setSetting(db, 'modules_enabled', JSON.stringify(toggle));
    }
    // welcome/framework/phonics/modules/review are recorded here; staff/rooms/children
    // are recorded by their own endpoints below (they may be skipped).
    const done = await markStep(db, name);
    res.json({ ok: true, step: name, steps_done: done });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /staff — bootstrap staff (manual add or client-parsed CSV rows) ───────
// Same columns as the authenticated POST /api/staff. Must create the first manager.
router.post('/staff', requireIncomplete, async (req, res) => {
  const db = getPool();
  const list = Array.isArray(req.body && req.body.staff) ? req.body.staff : [];
  if (!list.length) return res.status(400).json({ error: 'no_staff' });
  const created = [], errors = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i] || {};
    const first = String(s.first_name || '').trim();
    const last  = String(s.last_name  || '').trim();
    if (!first || !last) { errors.push({ row: i, error: 'name_required' }); continue; }
    const role = String(s.role || 'practitioner').trim();
    const pin  = s.pin != null ? String(s.pin).trim() : '';
    if (pin && (!/^\d+$/.test(pin) || (pin.length !== 4 && pin.length !== 6))) {
      errors.push({ row: i, error: 'bad_pin' }); continue;
    }
    let pinHash = null, pinLength = 4;
    if (pin) { pinHash = await bcrypt.hash(pin, 10); pinLength = pin.length; }
    try {
      const { rows } = await db.query(`
        INSERT INTO staff
          (first_name, last_name, preferred_name, email, role, room_id,
           pin_hash, pin_length, is_active, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,NOW(),NOW())
        RETURNING id, first_name, last_name, role, email`,
        [first, last, String(s.preferred_name || '').trim() || null,
         String(s.email || '').trim() || null, role,
         (s.room_id != null && s.room_id !== '') ? parseInt(s.room_id, 10) : null,
         pinHash, pinLength]);
      created.push(rows[0]);
    } catch (e) { errors.push({ row: i, error: e.message }); }
  }
  if (created.length) await markStep(db, 'staff');
  res.json({ ok: true, created, errors, manager_count: await managerCount(db) });
});

// ── POST /rooms — quick add rooms/classes (manual or client-parsed CSV) ────────
router.post('/rooms', requireIncomplete, async (req, res) => {
  const db = getPool();
  const list = Array.isArray(req.body && req.body.rooms) ? req.body.rooms : [];
  if (!list.length) return res.status(400).json({ error: 'no_rooms' });
  const created = [], errors = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i] || {};
    const name = String(r.name || '').trim();
    if (!name) { errors.push({ row: i, error: 'name_required' }); continue; }
    const capacity = (r.capacity != null && r.capacity !== '') ? parseInt(r.capacity, 10) : null;
    const minA = (r.min_age_months != null && r.min_age_months !== '') ? parseInt(r.min_age_months, 10) : null;
    const maxA = (r.max_age_months != null && r.max_age_months !== '') ? parseInt(r.max_age_months, 10) : null;
    try {
      const { rows } = await db.query(`
        INSERT INTO rooms (name, display_name, capacity, min_age_months, max_age_months, year_group, key_stage, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
        RETURNING id, name, capacity`,
        [name, String(r.display_name || name).trim(),
         Number.isFinite(capacity) ? capacity : null,
         Number.isFinite(minA) ? minA : null,
         Number.isFinite(maxA) ? maxA : null,
         String(r.year_group || '').trim() || null,
         String(r.key_stage || '').trim() || null]);
      created.push(rows[0]);
    } catch (e) { errors.push({ row: i, error: e.message }); }
  }
  if (created.length) await markStep(db, 'rooms');
  res.json({ ok: true, created, errors });
});

// ── POST /children — simple CSV bootstrap (rich importers stay in System) ──────
router.post('/children', requireIncomplete, async (req, res) => {
  const db = getPool();
  const list = Array.isArray(req.body && req.body.children) ? req.body.children : [];
  if (!list.length) return res.status(400).json({ error: 'no_children' });
  const created = [], errors = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i] || {};
    const first = String(c.first_name || '').trim();
    const last  = String(c.last_name  || '').trim();
    if (!first || !last) { errors.push({ row: i, error: 'name_required' }); continue; }
    const dob = String(c.date_of_birth || '').trim() || null;
    try {
      const { rows } = await db.query(`
        INSERT INTO children (first_name, last_name, date_of_birth, room_id, year_group, is_active, start_date)
        VALUES ($1,$2,$3,$4,$5,true,NOW())
        RETURNING id, first_name, last_name`,
        [first, last, dob,
         (c.room_id != null && c.room_id !== '') ? parseInt(c.room_id, 10) : null,
         String(c.year_group || '').trim() || null]);
      created.push(rows[0]);
    } catch (e) { errors.push({ row: i, error: e.message }); }
  }
  if (created.length) await markStep(db, 'children');
  res.json({ ok: true, created, errors });
});

// ── b720: the first-run model choice ─────────────────────────────────────────
// When the setting runs its own Ollama and nobody has chosen a model, pick the best one that box
// actually has (ai-models.js PREFERENCE) and write the ONE setting, local_model_default. The pinned
// purposes (pictures, night jobs, fast lane) get the same model only when their usual one is missing,
// so a one-model install works everywhere. A model NAME only is stored; the host stays in env.
async function chooseLocalModel(db) {
  try {
    if (String(process.env.AI_PROVIDER || '').toLowerCase() !== 'ollama') return null;
    const ai = require('../lib/ai-models');
    if (await getSetting(db, ai.LOCAL_DEFAULT_KEY)) return null;
    const r = await fetch(`${ai.host()}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const names = ((await r.json()).models || []).map((m) => m.name);
    const best = ai.bestInstalled(names);
    if (!best) return null;
    await setSetting(db, ai.LOCAL_DEFAULT_KEY, best);
    const have = new Set(names.map(ai.canonical));
    for (const p of ['vision', 'batch', 'fast']) {
      if (!have.has(ai.canonical(ai.PURPOSES[p].def))) await setSetting(db, ai.LOCAL_PREFIX + p, best);
    }
    return best;
  } catch (_) { return null; }
}

// ── POST /finish — validate ≥1 manager, lock the wizard, return login redirect ─
router.post('/finish', requireIncomplete, async (req, res) => {
  const db = getPool();
  try {
    if (await managerCount(db) < 1) {
      return res.status(400).json({ error: 'no_manager',
        message: 'Create at least one manager account before finishing.' });
    }
    await markStep(db, 'review');
    await chooseLocalModel(db);   // b720: never blocks finishing
    await setSetting(db, 'setup_complete', 'true');
    await setSetting(db, 'setup_finished_at', new Date().toISOString());
    res.json({ ok: true, redirect: '/login.html' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// b727 (10 Dec 2026) — the machine steps: network, email, backups, AI, remote support, security check.
// Same rules as Settings → This Wren box (src/lib/box-setup.js). Before setup is finished these are open to
// whoever holds the setup code; afterwards they refuse and the signed-in /api/box routes take over. Not a box: 404.
router.use('/box', boxOnly);
const boxSetup = require('../lib/box-setup');
const boxFail = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'Internal error', code: e.code });
router.get('/box', requireIncomplete, async (req, res) => { try { res.json(await boxSetup.state(getPool())); } catch (e) { boxFail(res, e); } });
router.post('/box/step/:name', requireIncomplete, async (req, res) => { try { res.json(await boxSetup.save(getPool(), String(req.params.name), req.body)); } catch (e) { boxFail(res, e); } });
router.post('/box/action/:name', requireIncomplete, (req, res) => { try { res.json(boxSetup.action(String(req.params.name))); } catch (e) { boxFail(res, e); } });
router.get('/box/request/:id', requireIncomplete, (req, res) => res.json(boxSetup.result(req.params.id) || { pending: true }));
router.get('/box/recovery-key', requireIncomplete, (req, res) => { res.set('Cache-Control', 'no-store'); const k = boxSetup.recoveryKey(); return k ? res.json({ key: k }) : res.status(404).json({ error: 'No recovery key is waiting.' }); });

module.exports = router;
