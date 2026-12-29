'use strict';
/**
 * b666 — the parents' newsletter pack. period = 'YYYY-MM' (drafted on the 1st, sent on the 26th).
 *
 * REUSES: the b663 simple builder (its Start fresh route and its two "pull in" helpers: this
 * half-term's published room themes, and the dates from the calendar), the newsletter's own
 * renderer for the fingerprint (exactly the HTML the Send button would email), and
 * POST /api/newsletter/:id/send-audience for the send.
 *
 * Wren does not write prose for parents here: a new draft holds only what the nursery's own
 * records say (themes and dates). Empty sections and "TBC" placeholders block the tick.
 * Nothing in the pack row is newsletter text: counts and ids only.
 */
const S = require('./index');
const PARENTS_ONLY = `COALESCE(audience,'parents') = 'parents'`;
const PLACEHOLDER = '(time to add|\\mTBC\\M|\\mTBA\\M|\\[.*to add.*\\]|XX+)';
const SEGMENTS = ['all_parents'];

function ym(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) throw new Error('newsletter period must be YYYY-MM');
  return { y: Number(m[1]), m: Number(m[2]) };
}
async function schedule(db, period, dates) {
  const { y, m } = ym(period);
  return { title: `${S.periodLabel(period)} newsletter`, draft_on: S.ymdOf(y, m, dates.newsletter.draft_dom), send_on: S.ymdOf(y, m, dates.newsletter.send_dom) };
}

async function findNewsletter(db, pack) {
  const linked = pack.summary_json && pack.summary_json.newsletter_id;
  if (linked) {
    const { rows } = await db.query(`SELECT * FROM newsletters WHERE id=$1`, [linked]);
    if (rows.length) return rows[0];
  }
  const { y, m } = ym(pack.period);
  const monthName = S.periodLabel(pack.period).split(' ')[0];
  const { rows } = await db.query(
    `SELECT * FROM newsletters
      WHERE ${PARENTS_ONLY} AND status='draft'
        AND ( (created_at AT TIME ZONE 'Europe/London') >= make_date($1,$2,1)
              AND (created_at AT TIME ZONE 'Europe/London') < (make_date($1,$2,1) + interval '1 month')
              OR title ILIKE $3 )
      ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1`, [y, m, `${monthName}%${y}%`]);
  return rows[0] || null;
}

async function createDraft(db, pack) {
  const simple = require('../../routes/newsletter-simple');
  const owner = await S.staffUser(db, (await S.ownerIds(db))[0]);
  const r = await S.callRoute(simple, 'post', '/simple/start', { body: { mode: 'fresh' }, user: owner });
  if (r.status >= 400) throw new Error('could not start a newsletter: ' + ((r.body && r.body.error) || r.status));
  const id = (r.body.newsletter && r.body.newsletter.id) || r.body.id;
  if (!id) throw new Error('the builder did not return a newsletter id');
  const title = `${S.periodLabel(pack.period)} Newsletter`;
  await db.query(`UPDATE newsletters SET title=$2, subject=$2, updated_at=now() WHERE id=$1`, [id, title]);
  const { pullDates, pullLearning } = simple._internal;
  let order = 0;
  const { rows: [mx] } = await db.query('SELECT COALESCE(max(section_order),-1)+1 AS n FROM newsletter_sections WHERE newsletter_id=$1', [id]);
  order = mx.n;
  for (const [heading, fn] of [['What we\'re learning', pullLearning], ['Dates for your diary', pullDates]]) {
    let text = '';
    try { text = ((await fn(db)) || {}).text || ''; } catch (_) {}
    if (!text) continue;
    await db.query(
      `INSERT INTO newsletter_sections (newsletter_id, section_type, title, raw_notes, final_content, metadata, section_order)
       VALUES ($1,'text',$2,$3,$3,$4,$5)`, [id, heading, text, JSON.stringify({ simple: true, signoff_pack: pack.id }), order++]);
  }
  return (await db.query('SELECT * FROM newsletters WHERE id=$1', [id])).rows[0];
}

async function render(db, nl) {
  const { renderNewsletter } = require('../../newsletter-renderer');
  const { regateSectionsForRender } = require('../newsletter-consent');
  const { getBranding } = require('../newsletter-branding');
  const nlImages = require('../newsletter-images');
  const { rows: sections } = await db.query('SELECT * FROM newsletter_sections WHERE newsletter_id=$1 ORDER BY section_order, id', [nl.id]);
  const html = renderNewsletter(nl, await nlImages.attachImages(db, await regateSectionsForRender(db, sections), { mode: 'email' }), await getBranding(db));
  return { html, sections };
}

async function fingerprint(db, pack) {
  const id = pack.summary_json && pack.summary_json.newsletter_id;
  const { rows } = id ? await db.query('SELECT * FROM newsletters WHERE id=$1', [id]) : { rows: [] };
  if (!rows.length) return { hash: S.sha('missing'), detail: { newsletter_id: id || null, missing: true } };
  const nl = rows[0];
  const { html, sections } = await render(db, nl);
  const { resolveSegments } = require('../newsletter-audiences');
  const { total } = await resolveSegments(db, SEGMENTS, {});
  // Signed photo links carry a fresh token each render: take the query string off every src.
  const stable = html.replace(/(src|href)="([^"?]+)\?[^"]*"/g, '$1="$2"');
  const detail = {
    newsletter_id: nl.id, status: nl.status, sections: sections.length, chars: stable.length, families: total,
    // per-section hashes say WHICH section changed without storing a word of it
    section_hashes: Object.fromEntries(sections.map(s => [s.id, S.sha(`${s.title}|${s.final_content || s.ai_draft || s.raw_notes || ''}|${JSON.stringify(s.metadata || {})}`).slice(0, 16)])),
    subject_hash: S.sha(`${nl.title}|${nl.subject}|${nl.from_name}`).slice(0, 16),
  };
  return { hash: S.sha(stable + '|' + SEGMENTS.join(',') + '|' + nl.status), detail };
}
function diff(a, b) {
  const out = { sections_changed: [], sections_added: [], sections_removed: [], heading_changed: false, families_from: a.families, families_to: b.families, status: b.status, missing: !!b.missing };
  const A = a.section_hashes || {}, B = b.section_hashes || {};
  for (const id of Object.keys(B)) { if (!A[id]) out.sections_added.push(Number(id)); else if (A[id] !== B[id]) out.sections_changed.push(Number(id)); }
  for (const id of Object.keys(A)) if (!B[id]) out.sections_removed.push(Number(id));
  out.heading_changed = a.subject_hash !== b.subject_hash;
  return out;
}
function diffText(h) {
  if (h.missing) return 'The newsletter it pointed at no longer exists.';
  if (h.status === 'sent') return 'The newsletter has already been sent by hand.';
  const bits = [];
  if (h.sections_changed.length) bits.push(`${h.sections_changed.length} section${h.sections_changed.length === 1 ? ' was' : 's were'} edited (section ids ${h.sections_changed.join(', ')}).`);
  if (h.sections_added.length) bits.push(`${h.sections_added.length} added.`);
  if (h.sections_removed.length) bits.push(`${h.sections_removed.length} removed.`);
  if (h.heading_changed) bits.push('The title or the From name changed.');
  if (!bits.length) bits.push('A picture, the layout or the branding changed.');
  if (h.families_from !== h.families_to) bits.push(`Families: ${h.families_from} → ${h.families_to}.`);
  return bits.join(' ');
}

async function build(db, pack, ctx = {}) {
  let nl = await findNewsletter(db, pack);
  let createdNow = false;
  if (!nl) { nl = await createDraft(db, pack); createdNow = true; }
  const { rows: secs } = await db.query('SELECT id, title, final_content, ai_draft, raw_notes, metadata FROM newsletter_sections WHERE newsletter_id=$1 ORDER BY section_order, id', [nl.id]);
  const body = s => String(s.final_content || s.ai_draft || s.raw_notes || '').trim();
  const empty = secs.filter(s => !body(s)).map(s => ({ type: 'section', id: s.id, note: 'no words yet' }));
  const { rows: ph } = await db.query(
    `SELECT id FROM newsletter_sections WHERE newsletter_id=$1 AND COALESCE(final_content, ai_draft, raw_notes, '') ~* $2`, [nl.id, PLACEHOLDER]);
  const unapproved = secs.filter(s => !String(s.final_content || '').trim() && body(s)).map(s => ({ type: 'section', id: s.id, note: 'an AI draft nobody has accepted yet' }));
  let pics = 0, hidden = 0;
  try { pics = (await db.query('SELECT count(*)::int n FROM newsletter_images WHERE newsletter_id=$1', [nl.id])).rows[0].n; } catch (_) {}
  hidden = secs.reduce((n, s) => n + Number((s.metadata && s.metadata.consent_hidden) || 0), 0);
  const { resolveSegments } = require('../newsletter-audiences');
  const { total } = await resolveSegments(db, SEGMENTS, {});
  const { rows: [prev] } = await db.query(
    `SELECT id, sent_to_count FROM newsletters WHERE ${PARENTS_ONLY} AND status='sent' ORDER BY sent_at DESC NULLS LAST LIMIT 1`);
  const words = secs.reduce((n, s) => n + (body(s) ? body(s).split(/\s+/).length : 0), 0);

  const checks = [
    { key: 'not_sent', label: 'This newsletter has not been sent already', result: nl.status === 'sent' ? 'fail' : 'pass', blocking: true, count: nl.status === 'sent' ? 1 : 0, items: [] },
    { key: 'has_sections', label: 'It has something in it', result: secs.length && words ? 'pass' : 'fail', blocking: true, count: secs.length ? 0 : 1, items: [],
      note: createdNow ? 'Wren started this draft from the room themes and the calendar. The rest is yours to write.' : '' },
    { key: 'empty', label: 'No empty sections', result: empty.length ? 'fail' : 'pass', blocking: true, count: empty.length, items: empty },
    { key: 'placeholders', label: 'No "TBC" or "time to add" left in', result: ph.length ? 'fail' : 'pass', blocking: true, count: ph.length, items: ph.map(r => ({ type: 'section', id: r.id, note: 'still has a placeholder' })) },
    { key: 'ai_unaccepted', label: 'Every section has been read and accepted', result: unapproved.length ? 'flag' : 'pass', count: unapproved.length, items: unapproved },
    { key: 'families', label: 'There are families to send it to', result: total > 0 ? 'pass' : 'fail', blocking: true, count: total > 0 ? 0 : 1, items: [], note: `${total} families.` },
    { key: 'photos', label: 'Pictures follow the photo consent rules', result: 'info', count: 0, items: [], note: `${pics} picture${pics === 1 ? '' : 's'}; ${hidden} hidden by the consent check. No photos of children go in a newsletter.` },
  ];
  const summary = {
    period: pack.period, newsletter_id: nl.id, sections: secs.length, words, pictures: pics, families: total,
    last_sent_to: prev ? prev.sent_to_count : null, change_families: prev && prev.sent_to_count != null ? total - prev.sent_to_count : null,
    created_by_wren: createdNow || !!(pack.summary_json && pack.summary_json.created_by_wren),
    to_look_at: 0,
  };
  summary.to_look_at = S.flaggedCount(checks);
  const withId = { ...pack, summary_json: summary };
  const files = [
    { kind: 'newsletter', label: 'Open the newsletter', href: `/newsletter.html?id=${nl.id}` },
    { kind: 'preview', label: 'Preview as the email', href: `/api/newsletter/${nl.id}/preview`, api: true },
  ];
  return { summary, checks, files, fingerprint: await fingerprint(db, withId) };
}

function headline(pack) {
  const s = pack.summary_json || {};
  const look = s.to_look_at ? ` ${s.to_look_at} to look at.` : ' Nothing flagged.';
  return `${S.periodLabel(pack.period)} newsletter is drafted: ${s.sections} section${s.sections === 1 ? '' : 's'}, ${s.words} words, for ${s.families} families.${look}`;
}

async function send(db, pack, ctx = {}) {
  const id = pack.approved_detail && pack.approved_detail.newsletter_id;
  const { rows: [nl] } = await db.query('SELECT id, status, sent_at FROM newsletters WHERE id=$1', [id]);
  if (!nl) return { ok: false, error: 'newsletter not found' };
  // The Send route has no already-sent check of its own.
  if (nl.status === 'sent' || nl.sent_at) return { ok: false, error: 'newsletter already sent; not sending again' };
  if (S.isDev() && process.env.SIGNOFF_DEV_REAL_HANDLERS !== '1') {
    return { ok: true, sent: 0, failed: 0, dev_fake: true, would_send: pack.approved_detail.families };
  }
  const user = await S.staffUser(db, pack.approved_by);
  const r = await S.callRoute(require('../../routes/newsletter'), 'post', '/:id/send-audience', { params: { id: String(id) }, body: { segments: SEGMENTS }, user });
  const b = r.body || {};
  return { ok: r.status < 400 && !b.error, http: r.status, sent: b.sent || 0, failed: b.failed || 0, total: b.total || 0,
    emailed: b.emailed, app_only: b.app_only, disabled: !!b.disabled, error: r.status >= 400 ? (b.error || 'send refused') : undefined };
}
function sentText(pack, r) {
  if (r.dev_fake) return `dev: would have gone to ${r.would_send} families. Nothing left the building.`;
  return `sent to ${r.sent} of ${r.total} families` + (r.failed ? `, ${r.failed} failed.` : ', none failed.');
}

module.exports = { schedule, build, fingerprint, diff, diffText, headline, send, sentText };
