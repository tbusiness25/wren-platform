'use strict';
/* ===========================================================================
 * room-boards.js — b690 (2026-12-02) — mounted at /api/room-boards.
 *
 * The Roost side of the wall screens (Settings → Room boards):
 *   GET    /                    every board, the rooms, the widget list, the options
 *   POST   /                    add a board (it starts with the default layout for its type)
 *   PATCH  /:id                 name, room, privacy level, light/dark, seconds per page, on/off
 *   PUT    /:id/layout          save the layout (checked: fits the grid, no overlaps)
 *   POST   /:id/layout/reset    back to the default layout for its type
 *   GET    /:id/preview         what that board would show right now (same reader, same privacy cut)
 *   POST   /:id/enrol-code      a one-time code for the screen's first-run page (shown once, 15 minutes)
 *   POST   /:id/sign-out        take the screen's token away
 *   POST   /:id/reader          { on }  the fob reader plugged into this screen (a b680 reader)
 *   GET    /notices             the notices
 *   POST   /notices             post one (title, text, optional picture, pin, when it ends, which boards)
 *   PATCH  /notices/:id         change one
 *   POST   /notices/:id/archive take one down
 *   GET    /notices/:id/image   its picture
 *   PUT    /options             birthdays, weather, how often a sleep check and a nappy are due
 *
 * WHO: a signed-in manager; every write is Roost-only. Nothing here returns a
 * board's token, and the enrol code is returned exactly once.
 * ===========================================================================*/

const express = require('express');
const router  = express.Router();
const { getPool }     = require('../db/pool');
const authenticate    = require('../middleware/auth');
const { hasRole }     = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const RB  = require('../lib/room-boards');
const TAP = require('../lib/tap-readers');

router.use(express.json({ limit: '3mb' }));   // a notice's picture arrives as base64 (the page shrinks it first)
router.use(authenticate);
router.use((req, res, next) => {
  if (!req.user || req.user.role === 'parent' || !hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) {
    return res.status(403).json({ error: 'forbidden', message: 'Managers only.' });
  }
  next();
});
function roost(req, res, next) {
  if ((req._portal || null) !== 'admin') return res.status(403).json({ error: 'forbidden_portal', message: 'This is done in Roost.' });
  next();
}
const fail = (res, e, where) => {
  if (e && e.status === 400) return res.status(400).json({ error: 'bad_request', message: e.message });
  if (e && e.code === '42P01') return res.status(503).json({ error: 'not_ready', message: 'Room boards are not set up on this Wren yet.' });
  console.error('[room-boards' + where + ']', e.message);
  res.status(500).json({ error: 'server_error' });
};

const SELECT = `SELECT b.*, r.name AS room_name, t.is_active AS reader_active, t.reader_id AS reader_name
                  FROM room_boards b LEFT JOIN rooms r ON r.id = b.room_id LEFT JOIN tap_readers t ON t.id = b.tap_reader_id`;
function out(b) {
  return Object.assign(RB.publicBoard(b), {
    is_active: b.is_active, layout: b.layout && Array.isArray(b.layout.pages) ? b.layout : RB.defaultLayout(b.kind),
    custom_layout: !!(b.layout && Array.isArray(b.layout.pages)),
    signed_in: !!b.token_hash, signed_in_at: b.token_issued_at, last_seen: b.last_seen,
    code_waiting: !!(b.enrol_code_hash && b.enrol_code_expires && new Date(b.enrol_code_expires) > new Date()),
    has_reader: !!b.tap_reader_id, reader_on: !!b.tap_reader_id && !!b.reader_active,
  });
}
const OPTION_KEYS = {
  board_weather: v => (v === 'off' ? 'off' : 'on'),
  board_birthdays_children: v => (v === 'off' ? 'off' : 'on'),
  board_birthday_optout_child_ids: v => [...new Set(String(v || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0))].join(','),
  board_sleep_check_minutes: v => String(Math.min(30, Math.max(5, Math.round(Number(v)) || 10))),
  sleep_overdue_reminder: v => (v === 'on' ? 'on' : 'off'),   // task 638: the reminder on Nest's sleep chart
  board_nappy_hours: v => String(Math.min(6, Math.max(1, Math.round(Number(v)) || 3))),
};
async function options(db) {
  return {
    board_weather: await RB.setting(db, 'board_weather', 'on'),
    board_birthdays_children: await RB.setting(db, 'board_birthdays_children', 'on'),
    board_birthday_optout_child_ids: await RB.setting(db, 'board_birthday_optout_child_ids', ''),
    board_sleep_check_minutes: await RB.setting(db, 'board_sleep_check_minutes', '10'),
    sleep_overdue_reminder: await RB.setting(db, 'sleep_overdue_reminder', 'off'),
    board_nappy_hours: await RB.setting(db, 'board_nappy_hours', '3'),
  };
}

router.get('/', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(SELECT + ' ORDER BY b.is_active DESC, b.kind DESC, b.name');
    const { rows: rooms } = await db.query('SELECT id, name FROM rooms ORDER BY id');
    res.json({
      boards: rows.map(out), rooms, cols: RB.COLS, rows: RB.ROWS, max_pages: RB.MAX_PAGES,
      widgets: Object.fromEntries(Object.entries(RB.WIDGETS).map(([k, v]) => [k, { label: v.label, icon: v.icon, w: v.w, h: v.h, office: !!v.office, blurb: v.blurb }])),
      options: await options(db),
      board_address: '/board',
    });
  } catch (e) { fail(res, e, ''); }
});

function boardFields(b, cur) {
  const kind = cur ? cur.kind : (b.kind === 'office' ? 'office' : 'room');
  const name = b.name != null ? String(b.name).trim().slice(0, 60) : (cur && cur.name);
  let roomId = b.room_id !== undefined ? (b.room_id === null || b.room_id === '' ? null : Number(b.room_id)) : (cur ? cur.room_id : null);
  if (roomId != null && !Number.isInteger(roomId)) roomId = NaN;
  const privacy = ['counts', 'names', 'detail'].includes(b.privacy) ? b.privacy : (cur ? cur.privacy : 'names');
  const theme = ['auto', 'light', 'dark'].includes(b.theme) ? b.theme : (cur ? cur.theme : 'auto');
  const rot = b.rotate_seconds != null ? Math.round(Number(b.rotate_seconds)) : (cur ? cur.rotate_seconds : 30);
  return { kind, name, roomId, privacy, theme, rot };
}

router.post('/', roost, async (req, res) => {
  const f = boardFields(req.body || {}, null);
  if (!f.name) return res.status(400).json({ error: 'name_required', message: 'Give the board a name, for example "Baby Room board".' });
  if (f.kind === 'room' && !Number.isInteger(f.roomId)) return res.status(400).json({ error: 'room_required', message: 'Choose the room this board is in.' });
  if (!(f.rot >= 10 && f.rot <= 600)) return res.status(400).json({ error: 'bad_rotate', message: 'Seconds per page must be between 10 and 600.' });
  try {
    const db = getPool();
    if (f.roomId != null && !(await db.query('SELECT 1 FROM rooms WHERE id = $1', [f.roomId])).rows.length) {
      return res.status(400).json({ error: 'room_required', message: 'Choose the room this board is in.' });
    }
    const { rows } = await db.query(
      `INSERT INTO room_boards (name, kind, room_id, privacy, theme, rotate_seconds, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [f.name, f.kind, f.kind === 'room' ? f.roomId : (Number.isInteger(f.roomId) ? f.roomId : null), f.privacy, f.theme, f.rot, req.user.id]);
    recordAudit({ req, action: 'create', entity_type: 'room_board', entity_id: rows[0].id, meta: { kind: f.kind, room_id: f.roomId, privacy: f.privacy } });
    const b = (await db.query(SELECT + ' WHERE b.id = $1', [rows[0].id])).rows[0];
    res.status(201).json({ board: out(b) });
  } catch (e) { fail(res, e, ' POST'); }
});

async function load(db, id) { return (await db.query(SELECT + ' WHERE b.id = $1', [Number(id) || 0])).rows[0] || null; }

router.patch('/:id', roost, async (req, res) => {
  try {
    const db = getPool();
    const cur = await load(db, req.params.id);
    if (!cur) return res.status(404).json({ error: 'not_found' });
    const b = req.body || {}, f = boardFields(b, cur);
    if (!f.name) return res.status(400).json({ error: 'name_required', message: 'A board needs a name.' });
    if (f.kind === 'room' && !Number.isInteger(f.roomId)) return res.status(400).json({ error: 'room_required', message: 'Choose the room this board is in.' });
    if (Number.isNaN(f.roomId)) return res.status(400).json({ error: 'room_required', message: 'Choose a room.' });
    if (!(f.rot >= 10 && f.rot <= 600)) return res.status(400).json({ error: 'bad_rotate', message: 'Seconds per page must be between 10 and 600.' });
    const active = typeof b.is_active === 'boolean' ? b.is_active : cur.is_active;
    await db.query(
      `UPDATE room_boards SET name=$2, room_id=$3, privacy=$4, theme=$5, rotate_seconds=$6, is_active=$7, updated_at=now() WHERE id=$1`,
      [cur.id, f.name, f.roomId, f.privacy, f.theme, f.rot, active]);
    // A room board's reader follows the board to its new room.
    if (cur.tap_reader_id && cur.kind === 'room' && f.roomId !== cur.room_id) {
      await db.query('UPDATE tap_readers SET room_id = $2, updated_at = now() WHERE id = $1', [cur.tap_reader_id, f.roomId]);
    }
    recordAudit({ req, action: 'update', entity_type: 'room_board', entity_id: cur.id,
                  meta: { privacy: f.privacy, room_id: f.roomId, is_active: active, was_privacy: cur.privacy } });
    res.json({ board: out(await load(db, cur.id)) });
  } catch (e) { fail(res, e, ' PATCH'); }
});

router.put('/:id/layout', roost, async (req, res) => {
  try {
    const db = getPool();
    const cur = await load(db, req.params.id);
    if (!cur) return res.status(404).json({ error: 'not_found' });
    const layout = RB.cleanLayout((req.body || {}).layout, cur.kind);
    await db.query('UPDATE room_boards SET layout = $2::jsonb, updated_at = now() WHERE id = $1', [cur.id, JSON.stringify(layout)]);
    recordAudit({ req, action: 'update', entity_type: 'room_board', entity_id: cur.id, meta: { layout: true, pages: layout.pages.length } });
    res.json({ board: out(await load(db, cur.id)) });
  } catch (e) { fail(res, e, ' layout'); }
});

router.post('/:id/layout/reset', roost, async (req, res) => {
  try {
    const db = getPool();
    const cur = await load(db, req.params.id);
    if (!cur) return res.status(404).json({ error: 'not_found' });
    await db.query('UPDATE room_boards SET layout = NULL, updated_at = now() WHERE id = $1', [cur.id]);
    res.json({ board: out(await load(db, cur.id)) });
  } catch (e) { fail(res, e, ' reset'); }
});

// What the board would show now. An unsaved layout can be sent to try it out first.
router.post('/:id/preview', async (req, res) => {
  try {
    const db = getPool();
    const cur = await load(db, req.params.id);
    if (!cur) return res.status(404).json({ error: 'not_found' });
    const b = req.body || {};
    const layout = b.layout ? RB.cleanLayout(b.layout, cur.kind) : (cur.layout && Array.isArray(cur.layout.pages) ? cur.layout : RB.defaultLayout(cur.kind));
    const as = Object.assign({}, cur, ['counts', 'names', 'detail'].includes(b.privacy) ? { privacy: b.privacy } : {});
    const data = await RB.boardData(db, as, RB.layoutTypes(layout));
    res.json(Object.assign(data, { board: RB.publicBoard(as), layout }));
  } catch (e) { fail(res, e, ' preview'); }
});

router.post('/:id/enrol-code', roost, async (req, res) => {
  try {
    const db = getPool();
    const cur = await load(db, req.params.id);
    if (!cur) return res.status(404).json({ error: 'not_found' });
    if (!cur.is_active) return res.status(409).json({ error: 'board_off', message: 'Switch the board on first.' });
    const code = RB.newEnrolCode();
    await db.query(
      `UPDATE room_boards SET enrol_code_hash = $2, enrol_code_expires = now() + make_interval(mins => $3::int), updated_at = now() WHERE id = $1`,
      [cur.id, RB.sha(code), RB.ENROL_CODE_MINUTES]);
    recordAudit({ req, action: 'board_enrol_code', entity_type: 'room_board', entity_id: cur.id });
    // The only time the code leaves the server. Using it signs out whichever screen had this board before.
    res.json({ code, minutes: RB.ENROL_CODE_MINUTES, shown_once: true, replaces_current_screen: !!cur.token_hash });
  } catch (e) { fail(res, e, ' enrol-code'); }
});

router.post('/:id/sign-out', roost, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE room_boards SET token_hash = NULL, token_issued_at = NULL, enrol_code_hash = NULL, enrol_code_expires = NULL, updated_at = now()
        WHERE id = $1 RETURNING id`, [Number(req.params.id) || 0]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    recordAudit({ req, action: 'board_signed_out', entity_type: 'room_board', entity_id: rows[0].id });
    res.json({ board: out(await load(db, rows[0].id)) });
  } catch (e) { fail(res, e, ' sign-out'); }
});

// The fob reader plugged into the screen's computer: a b680 reader with transport 'screen'.
// Its secret is random and is never shown: a 'screen' reader's taps are only taken from its board.
router.post('/:id/reader', roost, async (req, res) => {
  const on = !!(req.body && req.body.on);
  try {
    const db = getPool();
    const cur = await load(db, req.params.id);
    if (!cur) return res.status(404).json({ error: 'not_found' });
    if (cur.tap_reader_id) {
      await db.query('UPDATE tap_readers SET is_active = $2, updated_at = now() WHERE id = $1', [cur.tap_reader_id, on]);
    } else if (on) {
      const kind = cur.kind === 'room' ? 'room' : 'door';
      const base = ('screen-' + String(cur.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).slice(0, 40) || 'screen';
      let row = null;
      for (let i = 0; i < 20 && !row; i++) {
        const ins = await db.query(
          `INSERT INTO tap_readers (reader_id, label, kind, transport, room_id, direction, secret_hash, created_by)
           VALUES ($1,$2,$3,'screen',$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
          [i ? `${base}-${i + 1}` : base, (cur.name + ' (screen)').slice(0, 80), kind, kind === 'room' ? cur.room_id : null,
           kind === 'door' ? 'both' : 'in', TAP.hashSecret(TAP.newSecret()), req.user.id]);
        row = ins.rows[0] || null;
      }
      if (!row) return res.status(409).json({ error: 'name_taken' });
      await db.query('UPDATE room_boards SET tap_reader_id = $2, updated_at = now() WHERE id = $1', [cur.id, row.id]);
      recordAudit({ req, action: 'create', entity_type: 'tap_reader', entity_id: row.id, meta: { transport: 'screen', board_id: cur.id, kind } });
    }
    recordAudit({ req, action: 'update', entity_type: 'room_board', entity_id: cur.id, meta: { fob_reader: on } });
    res.json({ board: out(await load(db, cur.id)) });
  } catch (e) { fail(res, e, ' reader'); }
});

// ── Notices ────────────────────────────────────────────────────────────────
const noticeOut = r => ({ id: r.id, title: r.title, body: r.body, pinned: r.pinned, has_image: r.has_image, board_ids: r.board_ids,
  starts_at: r.starts_at, expires_at: r.expires_at, archived_at: r.archived_at, by: r.by || null,
  live: !r.archived_at && new Date(r.starts_at) <= new Date() && (!r.expires_at || new Date(r.expires_at) > new Date()) });

function noticeFields(b, cur) {
  const bad = m => Object.assign(new Error(m), { status: 400 });
  const title = b.title != null ? String(b.title).trim().slice(0, 90) : (cur && cur.title);
  if (!title) throw bad('A notice needs a title.');
  const body = b.body != null ? String(b.body).trim().slice(0, 1500) : (cur ? cur.body : '');
  const date = (v, was) => {
    if (v === undefined) return was;
    if (v === null || v === '') return null;
    const d = new Date(v); if (Number.isNaN(d.getTime())) throw bad('That date could not be read.'); return d;
  };
  const starts = date(b.starts_at, cur ? cur.starts_at : new Date()) || new Date();
  const expires = date(b.expires_at, cur ? cur.expires_at : null);
  if (expires && expires <= starts) throw bad('The end must be after the start.');
  let boards = cur ? cur.board_ids : null;
  if (b.board_ids !== undefined) {
    boards = Array.isArray(b.board_ids) && b.board_ids.length ? [...new Set(b.board_ids.map(Number).filter(Number.isInteger))] : null;
  }
  let image, mime;
  if (b.image_base64 === null) { image = null; mime = null; }
  else if (typeof b.image_base64 === 'string' && b.image_base64) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/s.exec(b.image_base64);
    if (!m) throw bad('The picture must be a JPEG, PNG or WebP.');
    image = Buffer.from(m[2], 'base64'); mime = m[1];
    if (image.length > 1.5 * 1024 * 1024) throw bad('That picture is too big. Use a smaller one.');
    const sig = image.subarray(0, 12);
    const okSig = (mime === 'image/jpeg' && sig[0] === 0xFF && sig[1] === 0xD8) ||
                  (mime === 'image/png' && sig.subarray(0, 4).toString('hex') === '89504e47') ||
                  (mime === 'image/webp' && sig.subarray(0, 4).toString() === 'RIFF' && sig.subarray(8, 12).toString() === 'WEBP');
    if (!okSig) throw bad('That file is not the kind of picture it says it is.');
  }
  return { title, body, starts, expires, boards, image, mime, pinned: typeof b.pinned === 'boolean' ? b.pinned : (cur ? cur.pinned : false) };
}
const NOTICE_SELECT = `SELECT n.id, n.title, n.body, n.pinned, (n.image IS NOT NULL) AS has_image, n.board_ids, n.starts_at, n.expires_at, n.archived_at,
                              COALESCE(s.preferred_name, s.first_name) AS by FROM board_notices n LEFT JOIN staff s ON s.id = n.created_by`;

router.get('/notices', async (req, res) => {
  try {
    const { rows } = await getPool().query(NOTICE_SELECT + ` WHERE n.archived_at IS NULL OR n.archived_at > now() - interval '30 days'
      ORDER BY (n.archived_at IS NOT NULL), n.pinned DESC, n.starts_at DESC, n.id DESC LIMIT 100`);
    res.json({ notices: rows.map(noticeOut) });
  } catch (e) { fail(res, e, '/notices'); }
});

router.post('/notices', roost, async (req, res) => {
  try {
    const f = noticeFields(req.body || {}, null);
    const { rows } = await getPool().query(
      `INSERT INTO board_notices (title, body, image, image_mime, pinned, board_ids, starts_at, expires_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [f.title, f.body, f.image || null, f.mime || null, f.pinned, f.boards, f.starts, f.expires, req.user.id]);
    recordAudit({ req, action: 'create', entity_type: 'board_notice', entity_id: rows[0].id, meta: { pinned: f.pinned, has_image: !!f.image } });
    const r = (await getPool().query(NOTICE_SELECT + ' WHERE n.id = $1', [rows[0].id])).rows[0];
    res.status(201).json({ notice: noticeOut(r) });
  } catch (e) { fail(res, e, ' POST notices'); }
});

router.patch('/notices/:id', roost, async (req, res) => {
  try {
    const db = getPool();
    const cur = (await db.query('SELECT * FROM board_notices WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!cur) return res.status(404).json({ error: 'not_found' });
    const f = noticeFields(req.body || {}, cur);
    await db.query(
      `UPDATE board_notices SET title=$2, body=$3, pinned=$4, board_ids=$5, starts_at=$6, expires_at=$7, updated_at=now(),
              image = CASE WHEN $8::boolean THEN $9::bytea ELSE image END,
              image_mime = CASE WHEN $8::boolean THEN $10 ELSE image_mime END
        WHERE id=$1`,
      [cur.id, f.title, f.body, f.pinned, f.boards, f.starts, f.expires, f.image !== undefined, f.image || null, f.mime || null]);
    recordAudit({ req, action: 'update', entity_type: 'board_notice', entity_id: cur.id });
    res.json({ notice: noticeOut((await db.query(NOTICE_SELECT + ' WHERE n.id = $1', [cur.id])).rows[0]) });
  } catch (e) { fail(res, e, ' PATCH notices'); }
});

router.post('/notices/:id/archive', roost, async (req, res) => {
  try {
    const { rows } = await getPool().query(`UPDATE board_notices SET archived_at = COALESCE(archived_at, now()), updated_at = now() WHERE id = $1 RETURNING id`, [Number(req.params.id)]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    recordAudit({ req, action: 'archive', entity_type: 'board_notice', entity_id: rows[0].id });
    res.json({ ok: true });
  } catch (e) { fail(res, e, ' archive'); }
});

router.get('/notices/:id/image', async (req, res) => {
  try {
    const { rows } = await getPool().query('SELECT image, image_mime FROM board_notices WHERE id = $1 AND image IS NOT NULL', [Number(req.params.id)]);
    if (!rows.length) return res.status(404).end();
    res.set('Content-Type', /^image\/(jpeg|png|webp)$/.test(rows[0].image_mime || '') ? rows[0].image_mime : 'image/jpeg');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    res.end(rows[0].image);
  } catch (e) { fail(res, e, ' image'); }
});

// ── Options ────────────────────────────────────────────────────────────────
router.put('/options', roost, async (req, res) => {
  try {
    const db = getPool(), b = req.body || {};
    for (const [key, tidy] of Object.entries(OPTION_KEYS)) {
      if (b[key] === undefined) continue;
      await db.query(
        `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [key, tidy(b[key]), req.user.id]);
    }
    RB.clearCache();
    recordAudit({ req, action: 'update', entity_type: 'room_board_options', entity_id: null, meta: { keys: Object.keys(b).filter(k => OPTION_KEYS[k]) } });
    res.json({ options: await options(db) });
  } catch (e) { fail(res, e, ' options'); }
});

module.exports = router;
