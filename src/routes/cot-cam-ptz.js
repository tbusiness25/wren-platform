'use strict';
/**
 * cot-cam-ptz.js — b714 (3 Dec 2026). Staff move the Baby Room cot cam from Nest (pan and tilt;
 * the E1 Pro has no optical zoom: zoom on the page is on-screen only).
 *
 * Attached to the cot cam router, so every route passes the SAME _admit() checks as watching
 * (portal, registered, switched on, who, nursery Wi-Fi) and logs as action 'ptz_cot_cam'.
 *
 *   GET  /api/cot-cam/ptz          is moving available, the saved positions, who is steering
 *   POST /api/cot-cam/ptz          { action: up|down|left|right|stop|preset, preset?, hold?, again? }
 *   POST /api/cot-cam/ptz/preset   managers: { name, home? }  save where it points now
 *   POST /api/cot-cam/ptz/home     managers: { preset }       which position it returns to ('' = none)
 *
 * Control messages go to the camera by ONVIF (src/lib/cot-cam-onvif.js says why not through Frigate).
 *
 * SETTINGS
 *   cotcam_ptz           'off' switches moving off (default on)
 *   cotcam_onvif_url     default http://192.0.2.186:8000 — NOT on a _dev database, where only this
 *                        setting counts, so a dev tablet can never turn the real camera by accident
 *   cotcam_home_preset   preset id it returns to
 *   cotcam_home_idle_s   seconds of no movement before it returns (default 120; 0 = never)
 *   cotcam_preset_labels JSON { id: name as typed }
 * ENV (the camera login; never in the database, never logged)
 *   COTCAM_ONVIF_USER, COTCAM_ONVIF_PASSWORD
 *
 * SAFETY: a held arrow must be re-sent every second or Wren stops the camera (HOLD_GRACE); a hold
 * never lasts past HOLD_MAX; the camera is given its own time-out too. One person steers at a time.
 * State (lock, timers) is in memory: one Wren process serves a camera.
 */
const express = require('express');
const { createClient } = require('../lib/cot-cam-onvif');

const DIRS = { left: [-0.5, 0], right: [0.5, 0], up: [0, 0.5], down: [0, -0.5] };
const T = { LOCK: 30_000, NUDGE: 400, HOLD_GRACE: 2_500, HOLD_MAX: 15_000, AUTH_BACKOFF: 10 * 60_000, LIST_TTL: 30_000, FAIL_TTL: 15_000 };
const RATE = { max: 25, per: 10_000 };
const MAX_PRESETS = 8;
const LAN_DEFAULT = 'http://192.0.2.186:8000';
const NOT_SET_UP = 'Moving the camera isn’t set up yet.';

module.exports = function attachPtz(router, h) {
  const { getPool, authenticate, hasRole, _settings, _camera, _admit, _inService, DEV_DB } = h;
  const S = { lock: null, moving: null, home: null, homeGen: 0, chain: Promise.resolve(), client: null, clientKey: '', blockedUntil: 0, list: null };
  const hits = new Map();

  // one command at a time, in the order they arrived (so a Stop can never overtake its Move)
  const serial = (fn) => { const run = S.chain.then(fn, fn); S.chain = run.catch(() => {}); return run; };

  async function config(db) {
    const s = await _settings(db, ['cotcam_ptz', 'cotcam_onvif_url', 'cotcam_home_preset', 'cotcam_home_idle_s', 'cotcam_preset_labels']);
    const enabled = String(s.cotcam_ptz || '').trim().toLowerCase() !== 'off';
    const url = String(s.cotcam_onvif_url || '').trim() || (DEV_DB ? '' : String(process.env.COTCAM_ONVIF_URL || LAN_DEFAULT));
    const user = process.env.COTCAM_ONVIF_USER || '';
    const password = process.env.COTCAM_ONVIF_PASSWORD || '';
    let labels = {};
    try { labels = JSON.parse(s.cotcam_preset_labels || '{}') || {}; } catch { labels = {}; }
    const idle = s.cotcam_home_idle_s === undefined || String(s.cotcam_home_idle_s).trim() === '' ? 120 : Number(s.cotcam_home_idle_s);
    return { enabled, url, user, password, ready: !!(url && user && password), labels,
      home: String(s.cotcam_home_preset || ''), idleS: Number.isFinite(idle) && idle > 0 ? idle : 0 };
  }

  function clientFor(cfg) {
    const key = [cfg.url, cfg.user, cfg.password].join('\n');
    if (key !== S.clientKey) { S.client = createClient({ url: cfg.url, user: cfg.user, password: cfg.password }); S.clientKey = key; S.blockedUntil = 0; S.list = null; }
    return S.client;
  }

  // Every call to the camera. A refused login is not retried for a while: repeated wrong
  // passwords lock a Reolink account, and that would take the picture down too.
  async function cam(cfg, fn) {
    const client = clientFor(cfg);
    if (Date.now() < S.blockedUntil) throw Object.assign(new Error('the camera refused the login'), { auth: true });
    try { return await fn(client); }
    catch (e) { if (e.auth) S.blockedUntil = Date.now() + T.AUTH_BACKOFF; throw e; }
  }

  async function presetList(cfg, fresh) {
    clientFor(cfg);
    const c = S.list;
    if (!fresh && c && Date.now() - c.at < (c.error ? T.FAIL_TTL : T.LIST_TTL)) { if (c.error) throw c.error; return c.items; }
    try { const items = await cam(cfg, (x) => x.presets()); S.list = { at: Date.now(), items }; return items; }
    catch (error) { S.list = { at: Date.now(), error }; throw error; }
  }
  const shaped = (cfg, items) => items.map((p) => ({ id: p.id, name: cfg.labels[p.id] || p.name, home: p.id === cfg.home }));

  const holder = () => (S.lock && S.lock.until > Date.now() ? S.lock : null);
  const lockView = (userId) => { const l = holder(); return l ? { by: l.name, mine: l.staffId === Number(userId), seconds: Math.ceil((l.until - Date.now()) / 1000) } : null; };
  async function firstName(db, id) {
    const { rows } = await db.query(`SELECT COALESCE(NULLIF(TRIM(preferred_name), ''), NULLIF(TRIM(first_name), '')) AS n FROM staff WHERE id = $1`, [id]);
    return (rows[0] && rows[0].n && rows[0].n.split(/\s+/)[0]) || 'a colleague';
  }
  const beingMoved = (res, l) => res.status(423).json({ error: 'being_moved', by: l.name, message: `Being moved by ${l.name}` });

  function overRate(id) {
    const now = Date.now();
    const list = (hits.get(id) || []).filter((t) => now - t < RATE.per);
    if (list.length >= RATE.max) { hits.set(id, list); return true; }
    list.push(now); hits.set(id, list);
    return false;
  }

  async function log(req, cameraId, granted, reason) {
    const { rows } = await getPool().query(
      `INSERT INTO camera_access_log (staff_id, camera_id, action, granted, reason, ip, user_agent, trigger_reason)
       VALUES ($1, $2, 'ptz_cot_cam', $3, $4, $5, $6, 'sleep_check') RETURNING id`,
      [req?.user?.id || null, cameraId, granted, String(reason).slice(0, 2000),
        String(req?.ip || '').slice(0, 64), String(req?.headers?.['user-agent'] || '').slice(0, 1000)]);
    return rows[0].id;
  }

  // ── stopping ────────────────────────────────────────────────────────────────
  async function halt(cfg) {
    if (S.moving) { clearTimeout(S.moving.timer); S.moving = null; }
    try { await cam(cfg, (x) => x.stop()); }
    catch (e) { if (e.auth) throw e; await cam(cfg, (x) => x.stop()); }      // one retry: a missed Stop matters
  }
  function deadMan(cfg, m, ms) {
    clearTimeout(m.timer);
    m.timer = setTimeout(() => {
      serial(async () => {
        if (S.moving !== m) return;
        await halt(cfg);
        await armHome(cfg);
      }).catch((e) => console.error('[cot-cam] auto stop failed:', e.message));
    }, Math.max(0, ms));
    m.timer.unref?.();
  }

  // ── back to the home position after a quiet spell ───────────────────────────
  function clearHome() { clearTimeout(S.home); S.home = null; S.homeGen += 1; }
  async function armHome(cfg, delayMs) {
    clearHome();
    if (!cfg.idleS || !cfg.home) return;
    const gen = S.homeGen;                 // a return already queued behind a newer command is dropped
    S.home = setTimeout(() => {
      serial(async () => { if (gen === S.homeGen) await goHome(delayMs !== undefined); })
        .catch((e) => console.error('[cot-cam] return home failed:', e.message));
    }, delayMs !== undefined ? delayMs : cfg.idleS * 1000);
    S.home.unref?.();
  }
  async function goHome(isRetry) {
    S.home = null;
    if (S.moving) return;
    const db = getPool();
    const cfg = await config(db);
    const camera = await _camera(db);
    if (!cfg.enabled || !cfg.ready || !cfg.home || !cfg.idleS || !camera || !camera.enabled || !(await _inService(db))) return;
    await log(null, camera.id, true, `AUTO: back to the home position after ${cfg.idleS} s with no movement${isRetry ? ' (second try)' : ''}`);
    try { await cam(cfg, (x) => x.goto(cfg.home)); }
    catch (e) { if (!isRetry && !e.auth) await armHome(cfg, 60_000); throw e; }
  }

  // The shared front door for the three POSTs.
  async function enter(req, res) {
    const db = getPool();
    const camera = await _camera(db);
    const ok = await _admit(req, res, db, camera, 'ptz_cot_cam');
    if (ok.refused) return null;
    const cfg = await config(db);
    if (!cfg.enabled) { await ok.refuse(409, 'ptz_off', 'Moving the camera is switched off.'); return null; }
    if (!cfg.ready) { res.status(503).json({ error: 'ptz_not_set_up', message: NOT_SET_UP }); return null; }
    return { db, camera, cfg, ok };
  }
  function failed(res, e) {
    console.error('[cot-cam] ptz failed:', e.message);
    if (res.headersSent) return;
    res.status(502).json({ error: 'ptz_failed', message: e.auth
      ? 'The camera refused Wren’s login, so it can’t be moved. Tell the office.'
      : 'The camera didn’t take that. Try again, and tell the office if it keeps happening.' });
  }

  router.get('/ptz', authenticate, async (req, res) => {
    try {
      const db = getPool();
      const camera = await _camera(db);
      const ok = await _admit(req, res, db, camera, 'ptz_cot_cam');
      if (ok.refused) return;
      const cfg = await config(db);
      const out = { enabled: cfg.enabled, ready: false, presets: [], can_manage: hasRole(req.user, 'manager'),
        lock: lockView(req.user.id), home_after_s: cfg.home ? cfg.idleS : 0, reason: null };
      if (!cfg.enabled) return res.json(out);
      if (!cfg.ready) return res.json({ ...out, reason: NOT_SET_UP });
      try { out.presets = shaped(cfg, await presetList(cfg)); out.ready = true; }
      catch (e) { out.reason = e.auth ? 'The camera refused Wren’s login, so it can’t be moved. Tell the office.' : 'The camera can’t be moved just now.'; }
      res.json(out);
    } catch (e) { failed(res, e); }
  });

  router.post('/ptz', authenticate, express.json({ limit: '2kb' }), async (req, res) => {
    const action = String(req.body?.action || '');
    if (!(action in DIRS) && action !== 'stop' && action !== 'preset') return res.status(400).json({ error: 'bad_action' });
    const hold = req.body?.hold === true;
    const again = req.body?.again === true;                // a keep-alive for an arrow still held
    try {
      const ctx = await enter(req, res);
      if (!ctx) return;
      const { db, camera, cfg, ok } = ctx;
      const me = Number(req.user.id);
      if (action !== 'stop' && overRate(me)) return res.status(429).json({ error: 'too_fast', message: 'Slow down a moment, then try again.' });
      const name = await firstName(db, me);
      await serial(async () => {
        const l = holder();
        if (l && l.staffId !== me) return beingMoved(res, l);
        const take = () => { S.lock = { staffId: me, name, until: Date.now() + T.LOCK }; };

        if (action === 'stop') {
          try { await log(req, camera.id, true, `ptz stop; ${ok.may.why}`); }
          catch (e) { console.error('[cot-cam] stop audit failed:', e.message); }   // stop anyway
          await halt(cfg);
          if (l) take();
          await armHome(cfg);
          return res.json({ ok: true, moving: false, lock: lockView(me) });
        }

        if (action in DIRS) {
          const m = S.moving;
          if (hold && again) {
            if (!m || m.staffId !== me || m.action !== action) return res.json({ ok: true, moving: false, lock: lockView(me) });
            take();
            deadMan(cfg, m, Math.min(T.HOLD_GRACE, m.started + T.HOLD_MAX - Date.now()));
            return res.json({ ok: true, moving: true, lock: lockView(me) });
          }
          // log row first: the camera does not move for a command that was not logged
          await log(req, camera.id, true, `ptz ${action} (${hold ? 'held' : 'nudge'}); ${ok.may.why}; ${ok.here.why}`);
          try {
            if (m) await halt(cfg);
            await cam(cfg, (x) => x.move(DIRS[action][0], DIRS[action][1], hold ? T.HOLD_MAX / 1000 : 1));
          } catch (e) { await armHome(cfg); throw e; }
          clearHome();
          take();
          S.moving = { staffId: me, action, started: Date.now(), timer: null };
          deadMan(cfg, S.moving, hold ? T.HOLD_GRACE : T.NUDGE);
          return res.json({ ok: true, moving: true, lock: lockView(me) });
        }

        const id = String(req.body?.preset || '');
        const preset = shaped(cfg, await presetList(cfg)).find((p) => p.id === id);
        if (!preset) return res.status(404).json({ error: 'no_such_preset', message: 'That position isn’t saved on the camera any more.' });
        await log(req, camera.id, true, `ptz to saved position "${preset.name}" (${preset.id}); ${ok.may.why}; ${ok.here.why}`);
        try {
          if (S.moving) await halt(cfg);
          await cam(cfg, (x) => x.goto(preset.id));
        } catch (e) { await armHome(cfg); throw e; }
        clearHome();
        take();
        if (!preset.home) await armHome(cfg);
        return res.json({ ok: true, moving: false, lock: lockView(me) });
      });
    } catch (e) { failed(res, e); }
  });

  const putSetting = (db, key, value, by) => db.query(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [key, value, by]);

  async function managerEnter(req, res) {
    const ctx = await enter(req, res);
    if (!ctx) return null;
    if (!hasRole(req.user, 'manager')) { await ctx.ok.refuse(403, 'managers_only', 'Only managers can change the saved positions.', `role=${req.user.role}`); return null; }
    return ctx;
  }

  router.post('/ptz/preset', authenticate, express.json({ limit: '2kb' }), async (req, res) => {
    const name = String(req.body?.name || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name || name.length > 30) return res.status(400).json({ error: 'bad_name', message: 'Give the position a name of up to 30 letters.' });
    try {
      const ctx = await managerEnter(req, res);
      if (!ctx) return;
      const { db, camera, ok } = ctx;
      const me = Number(req.user.id);
      const who = await firstName(db, me);
      await serial(async () => {
        const l = holder();
        if (l && l.staffId !== me) return beingMoved(res, l);
        const cfg = await config(db);
        const list = shaped(cfg, await presetList(cfg, true));
        const same = list.find((p) => p.name.toLowerCase() === name.toLowerCase());
        if (!same && list.length >= MAX_PRESETS) return res.status(409).json({ error: 'too_many', message: `There are already ${MAX_PRESETS} saved positions. Save over one of them by using its name.` });
        await log(req, camera.id, true, `ptz save position "${name}"${same ? ' (replaced)' : ''}${req.body?.home === true ? ' as home' : ''}; ${ok.may.why}`);
        if (S.moving) await halt(cfg);
        const id = await cam(cfg, (x) => x.setPreset(name, same && same.id));
        cfg.labels[id] = name;
        await putSetting(db, 'cotcam_preset_labels', JSON.stringify(cfg.labels), me);
        if (req.body?.home === true) { await putSetting(db, 'cotcam_home_preset', id, me); clearHome(); }
        S.lock = { staffId: me, name: who, until: Date.now() + T.LOCK };
        const next = await config(db);
        res.json({ ok: true, id, presets: shaped(next, await presetList(next, true)), home_after_s: next.home ? next.idleS : 0 });
      });
    } catch (e) { failed(res, e); }
  });

  router.post('/ptz/home', authenticate, express.json({ limit: '2kb' }), async (req, res) => {
    const id = String(req.body?.preset ?? '');
    try {
      const ctx = await managerEnter(req, res);
      if (!ctx) return;
      const { db, camera, cfg, ok } = ctx;
      await serial(async () => {
        const preset = id ? shaped(cfg, await presetList(cfg)).find((p) => p.id === id) : null;
        if (id && !preset) return res.status(404).json({ error: 'no_such_preset', message: 'That position isn’t saved on the camera any more.' });
        await log(req, camera.id, true, `ptz home position ${preset ? `set to "${preset.name}"` : 'cleared'}; ${ok.may.why}`);
        await putSetting(db, 'cotcam_home_preset', id, Number(req.user.id));
        const next = await config(db);
        await armHome(next);
        res.json({ ok: true, presets: shaped(next, await presetList(next)), home_after_s: next.home ? next.idleS : 0 });
      });
    } catch (e) { failed(res, e); }
  });

  return {
    _test: { S, T, RATE, reset() { clearHome(); if (S.moving) clearTimeout(S.moving.timer); Object.assign(S, { lock: null, moving: null, client: null, clientKey: '', blockedUntil: 0, list: null }); hits.clear(); } },
  };
};
