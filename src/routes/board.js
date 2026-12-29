'use strict';
/* ===========================================================================
 * board.js — b690 (2026-12-02) — mounted at /api/board.
 *
 * What a wall screen itself may call. Nobody is signed in on a wall, so none of
 * this uses a staff login. A board proves itself with ITS OWN token:
 *
 *   POST /enrol          { code }  the one-time code from Roost → the token, once
 *   GET  /me             this board: its name, room, privacy level and layout
 *   GET  /data           what its widgets show, already cut to its privacy level
 *   GET  /notice-image/:id   a notice's picture (the token rides in ?bt= because
 *                            an <img> cannot send a header)
 *   POST /tap            { uid }   a fob on the board's USB reader: goes through
 *                                  b680's processTap as this board's reader
 *   POST /tick           { kind, child_id, uid, … }  a sleep check or a nappy,
 *                                  ticked on the wall. WHO did it is the fob.
 *
 * The token is 32 random bytes, kept only as a sha256 in room_boards. It works on
 * these routes and nowhere else in Wren: no other route knows what it is. Roost
 * can take it away (Room boards → Sign this screen out).
 *
 * The two writes (tick) are the only child data a board can change, and both
 * need a registered staff fob read at that moment. Nothing here returns a fob
 * number, a photo, a date of birth, an allergy or a medicine.
 * ===========================================================================*/

const express = require('express');
const router  = express.Router();
const { getPool }     = require('../db/pool');
const { recordAudit } = require('../utils/audit');
const RB       = require('../lib/room-boards');
const TAP      = require('../lib/tap-readers');
const CLOCKDEV = require('../lib/clock-devices');

router.use(express.json({ limit: '8kb' }));

// Boards live on the Nest address (the kiosk opens http://<wren>:8092/board).
router.use((req, res, next) => {
  if ((req._portal || 'learning') !== 'learning') return res.status(404).json({ error: 'Not found' });
  res.set('Cache-Control', 'no-store');
  next();
});

const fail = (res, e, where) => {
  if (e && e.code === '42P01') return res.status(503).json({ error: 'not_ready', message: 'Room boards are not set up on this Wren yet.' });
  console.error('[board' + where + ']', e.message);
  res.status(500).json({ error: 'server_error' });
};

// ── Enrol: the one-time code from Roost ────────────────────────────────────
// Eight digits, fifteen minutes, one use. Wrong guesses are counted per address (ten in ten
// minutes and that address waits) and across everyone (twenty in fifteen minutes and every
// waiting code is thrown away). A right code is never counted.
const _tries = new Map();   // ip → [timestamps]
let _wrong = [];
const recentWrong = ip => (_tries.get(ip) || []).filter(t => Date.now() - t < 10 * 60000);
function tooMany(ip) { return recentWrong(ip).length >= 10; }
function noteWrong(ip) {
  const now = Date.now(), list = recentWrong(ip);
  list.push(now); _tries.set(ip, list);
  if (_tries.size > 500) for (const [k, v] of _tries) if (!v.some(t => now - t < 10 * 60000)) _tries.delete(k);
}
router.post('/enrol', async (req, res) => {
  const ip = CLOCKDEV.clientIp(req);
  if (tooMany(ip)) return res.status(429).json({ error: 'rate_limited', message: 'Too many tries. Wait ten minutes, then make a new code in Roost.' });
  const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
  if (code.length !== 8) { noteWrong(ip); return res.status(400).json({ error: 'bad_code', message: 'The code is eight digits.' }); }
  try {
    const db = getPool();
    const token = RB.newToken();
    const { rows } = await db.query(
      `UPDATE room_boards SET token_hash = $2, token_issued_at = now(), enrol_code_hash = NULL, enrol_code_expires = NULL,
              last_seen = now(), last_ip = $3, updated_at = now()
        WHERE enrol_code_hash = $1 AND enrol_code_expires > now() AND is_active = true
        RETURNING id, name`, [RB.sha(code), RB.sha(token), ip]);
    if (!rows.length) {
      noteWrong(ip);
      const now = Date.now();
      _wrong = _wrong.filter(t => now - t < 15 * 60000); _wrong.push(now);
      if (_wrong.length >= 20) {
        _wrong = [];
        await db.query(`UPDATE room_boards SET enrol_code_hash = NULL, enrol_code_expires = NULL WHERE enrol_code_hash IS NOT NULL`);
        console.warn('[board/enrol] 20 wrong codes in 15 minutes: every waiting code was cleared');
      }
      return res.status(403).json({ error: 'wrong_code', message: 'That code is not right, or it has run out. Make a new one in Roost.' });
    }
    recordAudit({ req, action: 'board_enrolled', entity_type: 'room_board', entity_id: rows[0].id, actor_type: 'system', meta: { ip } });
    res.json({ ok: true, token, board: { id: rows[0].id, name: rows[0].name } });
  } catch (e) { fail(res, e, '/enrol'); }
});

// ── Everything below needs the board's token ───────────────────────────────
const _seen = new Map();
router.use(async (req, res, next) => {
  try {
    const db = getPool();
    const board = await RB.boardForToken(db, RB.tokenFrom(req));
    if (!board) return res.status(401).json({ error: 'board_not_enrolled', message: 'This screen is not signed in to Wren.' });
    if (board.tap_reader_id) {
      const { rows } = await db.query('SELECT is_active FROM tap_readers WHERE id = $1', [board.tap_reader_id]);
      board.reader_active = !!(rows[0] && rows[0].is_active);
    }
    req.board = board;
    if (Date.now() - (_seen.get(board.id) || 0) > 60000) {
      _seen.set(board.id, Date.now());
      db.query('UPDATE room_boards SET last_seen = now(), last_ip = $2 WHERE id = $1', [board.id, CLOCKDEV.clientIp(req)]).catch(() => {});
    }
    next();
  } catch (e) { fail(res, e, ''); }
});

function boardOut(db, board) {
  const layout = board.layout && Array.isArray(board.layout.pages) ? board.layout : RB.defaultLayout(board.kind);
  return { board: RB.publicBoard(board), layout, cols: RB.COLS, rows: RB.ROWS,
           widgets: Object.fromEntries(Object.entries(RB.WIDGETS).map(([k, v]) => [k, { label: v.label, icon: v.icon }])) };
}

router.get('/me', async (req, res) => {
  try {
    const db = getPool();
    const out = boardOut(db, req.board);
    out.day = { start: await RB.setting(db, 'board_day_start', '07:30'), end: await RB.setting(db, 'board_day_end', '18:30') };
    res.json(out);
  } catch (e) { fail(res, e, '/me'); }
});

router.get('/data', async (req, res) => {
  try {
    const db = getPool();
    const out = boardOut(db, req.board);
    const data = await RB.boardData(db, req.board, RB.layoutTypes(out.layout));
    // The layout rides along so a change saved in Roost reaches the wall on the next read.
    res.json(Object.assign(data, { board: out.board, layout: out.layout }));
  } catch (e) { fail(res, e, '/data'); }
});

router.get('/notice-image/:id', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT image, image_mime FROM board_notices
        WHERE id = $1 AND image IS NOT NULL AND archived_at IS NULL AND starts_at <= now() AND (expires_at IS NULL OR expires_at > now())
          AND (board_ids IS NULL OR $2::int = ANY(board_ids))`, [Number(req.params.id) || 0, req.board.id]);
    if (!rows.length) return res.status(404).end();
    res.set('Content-Type', /^image\/(jpeg|png|webp)$/.test(rows[0].image_mime || '') ? rows[0].image_mime : 'image/jpeg');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, max-age=300');
    res.end(rows[0].image);
  } catch (e) { fail(res, e, '/notice-image'); }
});

// ── A fob on the board's own reader ────────────────────────────────────────
// The reader is a row in b680's tap_readers (transport 'screen'), made in Roost
// when "fob reader on this screen" is switched on. Its rules are b680's: a room
// board toggles the person in or out of that room; an office board clocks in or out.
router.post('/tap', async (req, res) => {
  const rl = CLOCKDEV.rateLimit({ deviceId: 'board:' + req.board.id, ip: CLOCKDEV.clientIp(req) });
  if (!rl.ok) return res.status(429).json({ ok: false, error: 'rate_limited' });
  try {
    const db = getPool();
    if (!req.board.tap_reader_id) return res.status(409).json({ ok: false, error: 'no_reader', message: 'This screen\'s fob reader is not switched on in Roost.' });
    const { rows } = await db.query(
      `SELECT t.*, r.name AS room_name FROM tap_readers t LEFT JOIN rooms r ON r.id = t.room_id WHERE t.id = $1`, [req.board.tap_reader_id]);
    const reader = rows[0];
    if (!reader || reader.transport !== 'screen') return res.status(409).json({ ok: false, error: 'no_reader' });
    if (!reader.is_active) return res.status(403).json({ ok: false, error: 'reader_disabled' });
    const handleFobEvent = require('./clockin').handleFobEvent;
    const out = await TAP.processTap(db, { reader, rawUid: req.body && req.body.uid, handleFobEvent });
    if (out.ok === false) return res.status(out.status || 400).json({ ok: false, error: out.error });
    res.json(Object.assign({ kind: reader.kind }, out));
  } catch (e) { fail(res, e, '/tap'); }
});

// ── Ticks from the wall ────────────────────────────────────────────────────
// A sleep check or a nappy, for a child who is signed in to THIS board's room now.
// The person is whoever holds the fob that was just read; no PIN is typed on a wall.
const TICKS = new Set(['sleep_check', 'sleep_awake', 'nappy']);
const NAPPY = new Set(['wet', 'soiled', 'clean']);
router.post('/tick', async (req, res) => {
  const b = req.body || {};
  const board = req.board;
  const rl = CLOCKDEV.rateLimit({ deviceId: 'board:' + board.id, ip: CLOCKDEV.clientIp(req) });
  if (!rl.ok) return res.status(429).json({ ok: false, error: 'rate_limited' });
  if (!TICKS.has(b.kind)) return res.status(400).json({ ok: false, error: 'bad_kind' });
  if (board.kind !== 'room' || board.privacy === 'counts') {
    return res.status(403).json({ ok: false, error: 'ticks_off', message: 'Ticks are off on this board. Use a tablet.' });
  }
  const childId = Number(b.child_id);
  if (!Number.isInteger(childId)) return res.status(400).json({ ok: false, error: 'bad_child' });
  const nappyState = b.kind === 'nappy' ? String(b.state || 'wet') : null;
  if (b.kind === 'nappy' && !NAPPY.has(nappyState)) return res.status(400).json({ ok: false, error: 'bad_state' });
  try {
    const db = getPool();
    const uid = TAP.normaliseUid(b.uid);
    if (!uid) return res.status(400).json({ ok: false, error: 'bad_uid', message: 'Could not read that fob. Try again.' });
    const fob = await TAP.findFob(db, uid);
    if (!fob || !fob.is_active || !fob.staff_active) {
      return res.status(403).json({ ok: false, error: 'unknown_fob', message: 'That fob is not registered to a member of staff.' });
    }
    const now = new Date();
    const here = await RB.childrenIn({ db, t: RB.londonParts(now) }, board.room_id);
    const child = here.find(c => c.id === childId);
    if (!child) return res.status(404).json({ ok: false, error: 'not_in_room', message: 'That child is not signed in to this room.' });

    let refTable, refId;
    if (b.kind === 'nappy') {
      const { rows } = await db.query(
        `INSERT INTO diary_entries (child_id, entry_type, occurred_at, nappy_state, share_with_parents, staff_id, status)
         VALUES ($1, 'nappy', $2, $3, true, $4, 'published') RETURNING id`, [childId, now, nappyState, fob.staff_id]);
      refTable = 'diary_entries'; refId = rows[0].id;
    } else {
      const initial = String(fob.first_name || 'X')[0].toUpperCase();
      const asleep = b.kind === 'sleep_check';
      const { rows } = await db.query(
        `INSERT INTO sleep_checks (child_id, staff_id, staff_initial, checked_at, breathing_ok, is_sleeping, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [childId, fob.staff_id, initial, now, asleep ? true : null, asleep, asleep ? 'Ticked on the room board' : 'Awake (room board)']);
      refTable = 'sleep_checks'; refId = rows[0].id;
    }
    await db.query(
      `INSERT INTO board_ticks (board_id, staff_id, kind, child_id, ref_table, ref_id, ticked_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [board.id, fob.staff_id, b.kind, childId, refTable, refId, now]);
    recordAudit({ req, action: 'board_tick', entity_type: refTable, entity_id: refId, actor_type: 'staff', actor_id: fob.staff_id,
                  meta: { board_id: board.id, kind: b.kind, child_id: childId } });
    res.json({ ok: true, kind: b.kind, by: fob.preferred_name || fob.first_name || 'Staff', child: RB.childName(child), at: RB.hhmmOf(now) });
  } catch (e) { fail(res, e, '/tick'); }
});

module.exports = router;
