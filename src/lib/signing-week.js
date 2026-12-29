'use strict';
/**
 * b681b (2026-12-01) — Wren Signing: the sign of the week, and what families have practised.
 * Shared by the staff API (src/routes/signing.js) and the families' API (src/routes/signing-families.js).
 *
 * The content is NOT copied here: it is the course row's content_json, which scripts/b681/seed-signing.js
 * writes from src/content/signing/course.json (itself written by /appsigning/scripts/build.py).
 *
 * Sign of the week: one value per room (signing_room_week). No value = the course order: the core signs
 * that are cleared to show, in the course's own order, one a week, the same for every room.
 * A sign held for checking (needs_check) is never a sign of the week and is never sent to families.
 */
const SLUG = 'wren-signing-key-word-signing';
const ANCHOR = Date.UTC(2026, 0, 5);                 // a Monday; week 0 of the course order
const WEEK_MS = 7 * 24 * 3600 * 1000;

const notReady = msg => Object.assign(new Error(msg), { notReady: true });

/** The published course's content. Throws {notReady} if it is not seeded or (unless allowDraft) not published. */
async function loadContent(db, { allowDraft = false } = {}) {
  const { rows } = await db.query('SELECT id, status, content_json FROM courses WHERE slug = $1', [SLUG]);
  if (!rows.length || !rows[0].content_json) throw notReady('not seeded');
  if (rows[0].status !== 'published' && !allowDraft) throw notReady('not published');
  return rows[0].content_json;
}

/** Monday of the current week in Europe/London, as 'YYYY-MM-DD'. */
function weekStart(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' })
    .formatToParts(now).map(x => [x.type, x.value]));
  const d = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
  const back = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[p.weekday];
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

/** Signs cleared to show, by id. */
function shownSigns(data) {
  return new Map(data.signs.filter(s => !s.needs_check && s.video && s.how).map(s => [s.id, s]));
}
/** The core signs that are cleared to show, in the course's order. */
function coreShown(data) {
  const shown = shownSigns(data);
  return (data.course.core40 || []).map(id => shown.get(id)).filter(Boolean);
}
/** The course-order sign for a week ('YYYY-MM-DD' Monday). */
function defaultSign(data, week) {
  const core = coreShown(data);
  if (!core.length) return null;
  const n = Math.floor((Date.parse(week + 'T00:00:00Z') - ANCHOR) / WEEK_MS);
  return core[((n % core.length) + core.length) % core.length];
}
/** What families (and the Nest picker) are given for one sign: words and the video link, nothing else. */
const publicSign = s => s && ({ id: s.id, word: s.word, how: s.how, tip: s.tip || '', when: s.when || '', note: s.note || '', video: s.video });

/**
 * Every room with the sign it is using this week.
 * -> [{ room_id, name, sign (full content row), chosen: bool, set_at, set_by }]
 */
async function roomSigns(db, data, week = weekStart()) {
  const shown = shownSigns(data), def = defaultSign(data, week);
  const { rows } = await db.query(`
    SELECT r.id AS room_id, r.name, w.sign_id, w.set_at, w.set_by
      FROM rooms r LEFT JOIN signing_room_week w ON w.room_id = r.id
     ORDER BY r.id`);
  return rows.map(r => {
    const picked = r.sign_id && shown.get(r.sign_id);            // a pick that was later held falls back to the course order
    return { room_id: r.room_id, name: r.name, sign: picked || def, chosen: !!picked, set_at: picked ? r.set_at : null, set_by: picked ? r.set_by : null };
  });
}

/**
 * Families who ticked a sign this week, per room and sign. A family is counted once however many of
 * its adults ticked (two parents of the same child are one family). Counts only: no names, no ids.
 * -> Map "<room_id>:<sign_id>" -> families
 */
async function familyCounts(db, week = weekStart()) {
  const { rows } = await db.query(`
    SELECT c.room_id, p.sign_id, count(DISTINCT fam.key)::int AS families
      FROM signing_family_practice p
      JOIN parent_portal_access a ON lower(a.email) = p.parent_email AND a.is_active = true
      JOIN children c ON c.id = a.child_id AND c.room_id IS NOT NULL
      CROSS JOIN LATERAL (
        SELECT min(a2.child_id) AS key FROM parent_portal_access a2 JOIN children c2 ON c2.id = a2.child_id
         WHERE lower(a2.email) = p.parent_email AND a2.is_active = true AND c2.room_id = c.room_id) fam
     WHERE p.week_start = $1 AND p.undone_at IS NULL
     GROUP BY c.room_id, p.sign_id`, [week]);
  return new Map(rows.map(r => [r.room_id + ':' + r.sign_id, r.families]));
}

/** Is the families' page switched on? (settings.parents_signing_enabled; off unless 'true') */
async function familiesEnabled(db) {
  const { rows } = await db.query("SELECT value FROM settings WHERE key = 'parents_signing_enabled'");
  return !!rows.length && String(rows[0].value).toLowerCase() === 'true';
}

/**
 * The same sign for a FAMILY. The content's note is written for staff; a sentence that tells the reader
 * to agree a version "as a team" or to "follow your training" is left out (the families' page says
 * "ask us which one we use" instead). Nothing is reworded or added.
 */
function familySign(s) {
  const p = publicSign(s);
  if (p && p.note) p.note = p.note.split(/(?<=\.)\s+/).filter(x => !/as a team|your training/i.test(x)).join(' ');
  return p;
}

module.exports = { SLUG, loadContent, weekStart, shownSigns, coreShown, defaultSign, publicSign, familySign, roomSigns, familyCounts, familiesEnabled };
