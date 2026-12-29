'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { getBranding } = require('../lib/newsletter-branding');
const { resolveCycle, ymd } = require('../lib/newsletter-cycle');
const { resolveSegments } = require('../lib/newsletter-audiences');
const planStatus = require('../lib/plan-status');
const nlImages = require('../lib/newsletter-images');

const managerOnly = (req, res, next) => {
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin']))
    return res.status(403).json({ error: 'Manager only' });
  next();
};
const guard = [authenticate, managerOnly];
const PARENTS_ONLY = `COALESCE(audience,'parents') = 'parents'`;
const TEAM_FROM = 'The management team';
const MAX_TEXT = 20000;

// Section types whose whole content is a heading plus words — these edit as a
// plain box. Everything else carries its content in metadata (dates, events,
// tiles…) and shows as a locked card with "Turn into plain text".
const PROSE_TYPES = new Set(['text', 'intro', 'what_weve_been', 'card', 'security_note',
  'ask', 'try_at_home', 'spotlight', 'team_learning']);

const DEFAULT_TITLES = {
  dates: 'Dates for the half-term', whats_on: "What's on", trips: 'Trips and outings',
  theme: "What we're exploring this half-term", new_starters: 'New faces joining us',
  menu: 'On the menu', funding: 'Funding: dates to know', standing_block: 'The usual reminders',
  planning_week: 'Weekly highlights', you_said_we_did: 'You said, we did',
  ask: 'One thing we would love from you', try_at_home: 'One thing to try at home',
  spotlight: 'Meet the team', team_learning: 'What our team is learning this half-term',
};

// The short menu under "+ Add section". `hint` is the grey prompt in the empty box.
const KINDS = {
  blank:         { label: 'Blank section',           title: '',                        hint: 'Write here.' },
  manager_note:  { label: 'Note from the manager',   title: 'A quick note from me',    hint: 'A few friendly lines to open with.' },
  whats_changed: { label: "What's changed",          title: "What's changed",          hint: 'Anything new or different since the last newsletter.' },
  learning:      { label: "What we're learning",     title: "What we're learning",     hint: 'What each room is exploring this half-term.', pull: 'learning' },
  dates:         { label: 'Dates for your diary',    title: 'Dates for your diary',    hint: 'One date per bullet line.', pull: 'dates' },
  volunteers:    { label: 'Santa / volunteers',      title: 'Volunteers wanted',       hint: 'What you need help with, when, and who to tell.' },
  free:          { label: 'Free text',               title: '',                        hint: 'Anything else you want to say.' },
};

function content(s) { return String(s.final_content || s.ai_draft || s.raw_notes || '').trim(); }
function itemsOf(s) { const m = s.metadata || {}; return Array.isArray(m.items) ? m.items : []; }
function isEditable(s) {
  if (PROSE_TYPES.has(s.section_type)) return true;
  if (s.section_type === 'you_said_we_did' && !itemsOf(s).length) return true;
  return false;
}

// Any section, of any type, as { title, text } in the plain bold/italic/bullet
// notation. Used by "Copy last month's" and "Turn into plain text".
// new_starters is the one type that names children: it flattens to NO text, so
// a copy never carries a name past the consent gate that produced it.
function flatten(s) {
  const m = s.metadata || {};
  const title = s.title || DEFAULT_TITLES[s.section_type] || '';
  const items = itemsOf(s);
  const join = a => a.filter(Boolean).join('\n');
  switch (s.section_type) {
    case 'dates':          return { title, text: join(items.map(i => `- ${i.label}: ${i.value}`)) };
    case 'whats_on':       return { title, text: join(items.map(e => `- **${e.title}**: ${[e.date_pretty, e.time, e.location].filter(Boolean).join(', ')}`)) };
    case 'trips':          return { title, text: join(items.map(o => `- **${o.destination}**: ${[o.date_pretty, o.purpose].filter(Boolean).join(', ')}`)) };
    case 'theme':          return { title, text: items.map(t => join([`**${t.theme}**`,
                                      (t.key_books || []).length ? `- Books we'll share: ${t.key_books.join(', ')}` : '',
                                      (t.songs || []).length ? `- Songs and rhymes: ${t.songs.join(', ')}` : ''])).join('\n\n') };
    case 'new_starters':   return { title, text: '' };
    case 'menu':           return { title, text: join(items.map(i => `- ${i.name}`)) };
    case 'funding':        return { title, text: join(items.map(f => `- ${f.name}: from ${f.term_starts_pretty}`)) };
    case 'standing_block': return { title, text: items.map(i => `**${i.heading}**\n${i.text}`).join('\n\n') };
    case 'planning_week':  return { title, text: join((m.days || []).map(d => `- ${String(d.day || '').replace(/^./, c => c.toUpperCase())}: ${d.activity || ''}`)) };
    case 'feature_grid':   return { title, text: join((m.tiles || []).map(t => `- **${t.name || ''}**: ${t.description || ''}`)) };
    case 'you_said_we_did': return { title, text: items.length
                                      ? join(items.map(p => `- You said: ${p.said || ''} We did: ${p.did || ''}`)) : content(s) };
    case 'cta':            return { title: m.heading || title, text: m.body || content(s) };
    default:               return { title, text: content(s) };
  }
}

function simpleSection(s, images) {
  const editable = isEditable(s);
  const flat = editable ? { title: s.title || '', text: content(s) } : flatten(s);
  return {
    id: s.id, order: s.section_order, type: s.section_type, editable,
    title: flat.title, text: flat.text,
    hint: (s.metadata && s.metadata.simple_hint) || '',
    images: images.filter(i => i.section_id === s.id),
  };
}

function imgRow(r) {
  return { id: r.id, section_id: r.section_id, alt_text: r.alt_text || '',
           url: nlImages.signPath(r.file_name, nlImages.WEB_TTL_SECONDS) };
}

async function loadNewsletter(db, id) {
  const nlId = parseInt(id, 10);
  if (!Number.isInteger(nlId)) return null;
  const { rows } = await db.query(`SELECT * FROM newsletters WHERE id=$1 AND ${PARENTS_ONLY}`, [nlId]);
  return rows[0] || null;
}

async function fullState(db, nl) {
  const { rows: sections } = await db.query(
    'SELECT * FROM newsletter_sections WHERE newsletter_id=$1 ORDER BY section_order, id', [nl.id]);
  let images = [];
  try {
    const { rows } = await db.query(
      'SELECT * FROM newsletter_images WHERE newsletter_id=$1 ORDER BY section_id, sort_order, id', [nl.id]);
    images = rows.map(r => { try { return imgRow(r); } catch (_) { return null; } }).filter(Boolean);
  } catch (e) { if (e.code !== '42P01') throw e; }
  const branding = await getBranding(db);
  const fromOptions = [...new Set([branding.managerName, TEAM_FROM, nl.from_name].filter(Boolean))];
  return {
    id: nl.id, title: nl.title || '', status: nl.status || 'draft',
    from_name: nl.from_name || branding.managerName || TEAM_FROM,
    from_options: fromOptions,
    sent_at: nl.sent_at, sent_to_count: nl.sent_to_count, updated_at: nl.updated_at,
    readonly: nl.status === 'sent',
    sections: sections.map(s => simpleSection(s, images)),
  };
}

function monthTitle() {
  const d = new Date();
  return d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'Europe/London' }) + ' Newsletter';
}
function academicYear() {
  const n = new Date(), y = n.getMonth() >= 8 ? n.getFullYear() : n.getFullYear() - 1;
  return `${y}-${y + 1}`;
}
function niceDate(d) {
  return new Date(ymd(d) + 'T12:00:00Z').toLocaleDateString('en-GB',
    { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}
function niceTime(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return '';
  const h = Number(m[1]), ap = h >= 12 ? 'pm' : 'am', h12 = h % 12 || 12;
  return m[2] === '00' ? `${h12}${ap}` : `${h12}:${m[2]}${ap}`;
}

// ── What the two "pulls from Wren" menu items put in the box ────────────────
// Both return plain text the manager then edits like any other — it is a
// starting point typed for them, not a live block, so nothing changes under
// them after they have read it.

// This half-term's PUBLISHED room themes (a plan still in draft stays out — b290).
async function pullLearning(db) {
  const cycle = await resolveCycle(db);
  const period = cycle && (cycle.current || cycle.next);
  if (!period) return { text: '', found: 0, note: 'No term dates are loaded, so there are no room themes to pull in.' };
  const gate = await planStatus.publishedOnlySql(db, 'p');
  let rows = [];
  try {
    ({ rows } = await db.query(`
      SELECT p.theme, p.key_books, p.songs, r.name AS room
        FROM term_plans p LEFT JOIN rooms r ON r.id = p.room_id
       WHERE (p.school_term_id = ANY($1::int[]) OR p.term_name = $2)
         AND p.theme IS NOT NULL AND p.theme <> ''${gate}
       ORDER BY p.room_id`, [period.school_term_ids || [], period.name]));
  } catch (e) { console.error('[b663] pullLearning:', e.message); }
  const arr = v => (Array.isArray(v) ? v.filter(Boolean) : []);
  const text = rows.map(p => [
    `**${p.room ? p.room + ': ' : ''}${p.theme}**`,
    arr(p.key_books).length ? `- Books we'll share: ${arr(p.key_books).join(', ')}` : '',
    arr(p.songs).length ? `- Songs and rhymes: ${arr(p.songs).join(', ')}` : '',
  ].filter(Boolean).join('\n')).join('\n\n');
  return { text, found: rows.length, period: period.name,
           note: rows.length ? null : `No published room themes for ${period.name} yet. Write it here, or publish the room plans and add this section again.` };
}

// Closures, events for parents, bank holidays and the end of term, from today
// for the next ten weeks. One bullet per date.
async function pullDates(db) {
  const from = ymd(new Date());
  const to = ymd(new Date(Date.now() + 70 * 86400000));
  const lines = [];
  try {
    const { rows } = await db.query(`
      SELECT title, event_date, end_date, start_time, location, category
        FROM events
       WHERE is_published = true
         AND event_date BETWEEN $1 AND $2
         AND (audience IS NULL OR audience IN ('all','parents'))
       ORDER BY event_date, start_time NULLS LAST`, [from, to]);
    for (const e of rows) {
      const closed = ['closure', 'inset'].includes(e.category);
      const when = e.end_date && ymd(e.end_date) !== ymd(e.event_date)
        ? `${niceDate(e.event_date)} to ${niceDate(e.end_date)}` : niceDate(e.event_date);
      const extra = [closed ? '' : niceTime(e.start_time), closed ? '' : e.location].filter(Boolean).join(', ');
      lines.push({ d: ymd(e.event_date), t: `- **${when}**: ${closed && !/closed/i.test(e.title) ? 'Nursery closed, ' : ''}${e.title}${extra ? ` (${extra})` : ''}` });
    }
  } catch (e) { console.error('[b663] pullDates events:', e.message); }
  try {
    const { rows } = await db.query(
      `SELECT holiday_date, name FROM bank_holidays
        WHERE holiday_date BETWEEN $1 AND $2 AND division = 'england-and-wales'
        ORDER BY holiday_date`, [from, to]);
    for (const b of rows) lines.push({ d: ymd(b.holiday_date), t: `- **${niceDate(b.holiday_date)}**: Nursery closed, ${b.name}` });
  } catch (e) { console.error('[b663] pullDates bank holidays:', e.message); }
  try {
    const cycle = await resolveCycle(db);
    const p = cycle && cycle.current;
    if (p && ymd(p.end_date) >= from && ymd(p.end_date) <= to)
      lines.push({ d: ymd(p.end_date), t: `- **${niceDate(p.end_date)}**: Last day of ${p.name}` });
  } catch (e) { console.error('[b663] pullDates term:', e.message); }
  lines.sort((a, b) => a.d.localeCompare(b.d));
  return { text: lines.map(l => l.t).join('\n'), found: lines.length,
           note: lines.length ? null : 'Nothing in the calendar for the next ten weeks. Add your dates here, one per bullet line.' };
}

// ── Where the page starts ────────────────────────────────────────────────────
// GET /simple/state — the draft to carry on with (the one touched last), the
// last one sent (for "Copy last month's"), and a short list to open another.
router.get('/simple/state', guard, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT id, title, status, sent_at, updated_at, created_at
        FROM newsletters WHERE ${PARENTS_ONLY}
       ORDER BY COALESCE(sent_at, updated_at, created_at) DESC NULLS LAST LIMIT 40`);
    const draft = rows.filter(r => r.status !== 'sent')
      .sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at))[0] || null;
    const lastSent = rows.filter(r => r.status === 'sent')
      .sort((a, b) => new Date(b.sent_at || 0) - new Date(a.sent_at || 0))[0] || null;
    res.json({
      draft_id: draft ? draft.id : null,
      last_sent: lastSent ? { id: lastSent.id, title: lastSent.title, sent_at: lastSent.sent_at } : null,
      newsletters: rows.map(r => ({ id: r.id, title: r.title || 'Untitled', status: r.status || 'draft', sent_at: r.sent_at, updated_at: r.updated_at })),
      kinds: Object.entries(KINDS).map(([key, k]) => ({ key, label: k.label, pulls: !!k.pull })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /simple/start { mode: 'fresh' | 'copy', source_id? }
// 'copy' with no source_id copies the last newsletter sent. Headings and words
// come across as plain sections; pictures do not (a picture belongs to the
// newsletter it was ticked "no children" for).
router.post('/simple/start', guard, async (req, res) => {
  const mode = (req.body || {}).mode === 'copy' ? 'copy' : 'fresh';
  const db = getPool();
  const client = await db.connect();
  try {
    let source = null, sourceSections = [];
    if (mode === 'copy') {
      if ((req.body || {}).source_id) source = await loadNewsletter(db, req.body.source_id);
      else {
        const { rows } = await db.query(`
          SELECT * FROM newsletters WHERE ${PARENTS_ONLY}
           ORDER BY (status='sent') DESC, COALESCE(sent_at, updated_at) DESC NULLS LAST LIMIT 1`);
        source = rows[0] || null;
      }
      if (!source) return res.status(404).json({ error: 'There is no earlier newsletter to copy yet.' });
      ({ rows: sourceSections } = await db.query(
        'SELECT * FROM newsletter_sections WHERE newsletter_id=$1 ORDER BY section_order, id', [source.id]));
    }
    const branding = await getBranding(db);
    let term = '';
    try { const c = await resolveCycle(db); term = (c && c.current && c.current.name) || ''; } catch (_) {}
    const title = monthTitle();
    await client.query('BEGIN');
    const { rows: [nl] } = await client.query(`
      INSERT INTO newsletters (title, term, academic_year, subject, status, from_name)
      VALUES ($1::text,$2,$3,$1::text,'draft',$4) RETURNING *`,
      [title, term, academicYear(), (source && source.from_name) || branding.managerName || TEAM_FROM]);
    let n = 0;
    for (const s of sourceSections) {
      const f = flatten(s);
      if (!f.title && !f.text) continue;
      await client.query(`
        INSERT INTO newsletter_sections (newsletter_id, section_type, title, raw_notes, final_content, metadata, section_order)
        VALUES ($1,'text',$2,$3,$3,$4,$5)`,
        [nl.id, String(f.title || '').slice(0, 250), f.text, JSON.stringify({ simple: true, copied_from: s.id }), n++]);
    }
    await client.query('COMMIT');
    res.json({ ...(await fullState(db, nl)), copied_from: source ? { id: source.id, title: source.title } : null });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

// GET /simple/:id — the whole page in one call.
router.get('/simple/:id', guard, async (req, res) => {
  try {
    const db = getPool();
    const nl = await loadNewsletter(db, req.params.id);
    if (!nl) return res.status(404).json({ error: 'Newsletter not found' });
    res.json(await fullState(db, nl));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Every write below goes through this: parents newsletter, and not yet sent.
async function editable(req, res) {
  const db = getPool();
  const nl = await loadNewsletter(db, req.params.id);
  if (!nl) { res.status(404).json({ error: 'Newsletter not found' }); return null; }
  if (nl.status === 'sent') { res.status(409).json({ error: 'This newsletter has been sent, so it can no longer be changed. Use "Copy this one" to start the next.' }); return null; }
  return { db, nl };
}

// PUT /simple/:id { title?, from_name? } — the email subject follows the title.
router.put('/simple/:id', guard, async (req, res) => {
  try {
    const ctx = await editable(req, res); if (!ctx) return;
    const b = req.body || {};
    const title = b.title != null ? String(b.title).trim().slice(0, 250) : null;
    const from = b.from_name != null ? String(b.from_name).trim().slice(0, 120) : null;
    const { rows } = await ctx.db.query(`
      UPDATE newsletters SET
        title     = COALESCE($2::text, title),
        subject   = COALESCE($2::text, subject),
        from_name = COALESCE(NULLIF($3,''), from_name),
        updated_at = NOW()
      WHERE id=$1 RETURNING id, title, from_name, updated_at`, [ctx.nl.id, title, from]);
    res.json({ ok: true, ...rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /simple/:id/sections { kind } — adds a plain section at the end.
router.post('/simple/:id/sections', guard, async (req, res) => {
  try {
    const ctx = await editable(req, res); if (!ctx) return;
    const kind = KINDS[(req.body || {}).kind] ? req.body.kind : 'blank';
    const k = KINDS[kind];
    let text = '', note = null;
    if (k.pull === 'learning') ({ text, note } = await pullLearning(ctx.db));
    if (k.pull === 'dates')    ({ text, note } = await pullDates(ctx.db));
    const { rows: mx } = await ctx.db.query(
      'SELECT COALESCE(MAX(section_order), -1) + 1 AS next FROM newsletter_sections WHERE newsletter_id=$1', [ctx.nl.id]);
    const { rows: [row] } = await ctx.db.query(`
      INSERT INTO newsletter_sections (newsletter_id, section_type, title, raw_notes, final_content, metadata, section_order)
      VALUES ($1,'text',$2,$3,$3,$4,$5) RETURNING *`,
      [ctx.nl.id, k.title, text, JSON.stringify({ simple: true, simple_kind: kind, simple_hint: k.hint }), mx[0].next]);
    await ctx.db.query('UPDATE newsletters SET updated_at=NOW() WHERE id=$1', [ctx.nl.id]);
    res.json({ section: simpleSection(row, []), note });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /simple/:id/sections/:sid { title?, text? } — autosave for one section.
router.put('/simple/:id/sections/:sid', guard, async (req, res) => {
  try {
    const ctx = await editable(req, res); if (!ctx) return;
    const b = req.body || {};
    const { rows: cur } = await ctx.db.query(
      'SELECT * FROM newsletter_sections WHERE id=$1 AND newsletter_id=$2', [req.params.sid, ctx.nl.id]);
    if (!cur.length) return res.status(404).json({ error: 'Section not found' });
    if (!isEditable(cur[0])) return res.status(400).json({ error: 'This section is filled in by Wren. Turn it into plain text first.' });
    const title = b.title != null ? String(b.title).slice(0, 250) : null;
    const text = b.text != null ? String(b.text).replace(/\r\n?/g, '\n').slice(0, MAX_TEXT) : null;
    await ctx.db.query(`
      UPDATE newsletter_sections SET
        title         = COALESCE($3, title),
        raw_notes     = COALESCE($4, raw_notes),
        final_content = COALESCE($4, final_content),
        ai_draft      = CASE WHEN $4::text IS NULL THEN ai_draft ELSE '' END,
        updated_at    = NOW()
      WHERE id=$1 AND newsletter_id=$2`, [req.params.sid, ctx.nl.id, title, text]);
    const { rows: [u] } = await ctx.db.query('UPDATE newsletters SET updated_at=NOW() WHERE id=$1 RETURNING updated_at', [ctx.nl.id]);
    res.json({ ok: true, saved_at: u.updated_at });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /simple/:id/sections/:sid/plain — an old-builder section (dates table,
// events cards, tiles…) becomes an ordinary heading-and-text section.
router.post('/simple/:id/sections/:sid/plain', guard, async (req, res) => {
  try {
    const ctx = await editable(req, res); if (!ctx) return;
    const { rows: cur } = await ctx.db.query(
      'SELECT * FROM newsletter_sections WHERE id=$1 AND newsletter_id=$2', [req.params.sid, ctx.nl.id]);
    if (!cur.length) return res.status(404).json({ error: 'Section not found' });
    const f = flatten(cur[0]);
    const { rows: [row] } = await ctx.db.query(`
      UPDATE newsletter_sections SET section_type='text', title=$3, raw_notes=$4, final_content=$4, ai_draft='',
             metadata = jsonb_build_object('simple', true, 'was_type', section_type::text), updated_at=NOW()
       WHERE id=$1 AND newsletter_id=$2 RETURNING *`,
      [req.params.sid, ctx.nl.id, String(f.title || '').slice(0, 250), f.text]);
    res.json({ section: simpleSection(row, []) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /simple/:id/order { ids:[…] } — the order after a drag. Every id must be
// one of this newsletter's sections, and all of them must be there.
router.put('/simple/:id/order', guard, async (req, res) => {
  try {
    const ctx = await editable(req, res); if (!ctx) return;
    const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(Number) : [];
    const { rows } = await ctx.db.query('SELECT id FROM newsletter_sections WHERE newsletter_id=$1', [ctx.nl.id]);
    const have = new Set(rows.map(r => r.id));
    if (ids.length !== have.size || new Set(ids).size !== ids.length || ids.some(i => !have.has(i)))
      return res.status(400).json({ error: 'That order does not match this newsletter. Reload the page.' });
    await ctx.db.query(`
      UPDATE newsletter_sections s SET section_order = o.ord - 1
        FROM unnest($2::int[]) WITH ORDINALITY AS o(id, ord)
       WHERE s.id = o.id AND s.newsletter_id = $1`, [ctx.nl.id, ids]);
    await ctx.db.query('UPDATE newsletters SET updated_at=NOW() WHERE id=$1', [ctx.nl.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /simple/:id/send-check — what the Send box says before anything goes.
// Counts only: how many addresses "All parents" resolves to (the same resolver
// the send itself uses), and anything that should stop a send.
router.get('/simple/:id/send-check', guard, async (req, res) => {
  try {
    const db = getPool();
    const nl = await loadNewsletter(db, req.params.id);
    if (!nl) return res.status(404).json({ error: 'Newsletter not found' });
    const { rows: secs } = await db.query(
      'SELECT * FROM newsletter_sections WHERE newsletter_id=$1 ORDER BY section_order, id', [nl.id]);
    let pics = 0;
    try { pics = (await db.query('SELECT count(*)::int n FROM newsletter_images WHERE newsletter_id=$1', [nl.id])).rows[0].n; }
    catch (e) { if (e.code !== '42P01') throw e; }
    const empty = secs.filter(s => isEditable(s) && !content(s)).length;
    const hidden = secs.reduce((n, s) => n + Number((s.metadata && s.metadata.consent_hidden) || 0), 0);
    const problems = [];
    if (nl.status === 'sent') problems.push('This newsletter has already been sent.');
    if (!String(nl.title || '').trim()) problems.push('Give the newsletter a title.');
    if (!secs.length) problems.push('Add at least one section.');
    if (empty) problems.push(`${empty} ${empty === 1 ? 'section has' : 'sections have'} no words yet. Write something or delete ${empty === 1 ? 'it' : 'them'}.`);
    const { total } = await resolveSegments(db, ['all_parents'], {});
    res.json({ families: total, sections: secs.length, pictures: pics, consent_hidden: hidden,
               problems, can_send: !problems.length && total > 0 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports._internal = { flatten, isEditable, KINDS, pullDates, pullLearning };
