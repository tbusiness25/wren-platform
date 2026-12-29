'use strict';

const { getPool } = require('../db/pool');
const knowledgeLayers = require('./knowledge-layers');
const askWrenKnowledge = require('./ask-wren-knowledge');

const MAX_TEXT = 900;
const clip = (s) => { s = String(s || ''); return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '…' : s; };
const ymd = (d) => { if (!d) return null; const dt = d instanceof Date ? d : new Date(d); return isNaN(dt) ? null : dt.toISOString().slice(0, 10); };

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are', 'we', 'our',
  'should', 'would', 'could', 'do', 'does', 'did', 'it', 'this', 'that', 'with', 'have', 'has', 'be', 'been',
  'at', 'if', 'as', 'by', 'from', 'about', 'can', 'will', 'i', 'wants', 'want']);
/** Whole-word, length>2, stopword-filtered — same floor as ask-wren-knowledge's keywords(). */
function keywords(q) {
  // Release review 12 Nov: deduped (a repeated word must not count twice toward
  // the two-keyword floor) and apostrophes/hyphens dropped (they broke to_tsquery).
  const out = String(q || '').toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').replace(/['-]/g, '').split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
  return [...new Set(out)];
}
/**
 * A row counts as relevant only if AT LEAST TWO of the question's keywords
 * appear in it. A one-keyword question (often a single word like "staff" or
 * "money" left over after stopword-filtering) is too little signal for a
 * trawl of real correspondence to be safe or useful, so it matches NOTHING
 * here rather than falling back to a single-word match. Measured (NOTES
 * "Coverage audit"): a single-keyword OR match against real inbox content
 * matched an unrelated seeded email on nothing but the word "staff", which is
 * both noise (an irrelevant fact in the prompt) and a minimisation problem
 * (routing a real colleague's or family's email into the gather step for a
 * question that was never about them).
 */
function matchScore(cols, words, params) {
  if (words.length < 2) return null;
  const list = words.slice(0, 8);
  const perWord = list.map((w) => {
    params.push(`\\m${w}\\M`);   // whole word: "them" must not match "theme"
    const p = `$${params.length}`;
    return `(CASE WHEN ${cols.map((c) => `${c} ~* ${p}`).join(' OR ')} THEN 1 ELSE 0 END)`;
  });
  return `(${perWord.join(' + ')})`;
}
function ilikeAtLeast2(cols, words, params) {
  const score = matchScore(cols, words, params);
  return score ? { where: `${score} >= 2`, score } : { where: '1=0', score: '0' };
}

// ── 1. precedent — ladn.decision_log, category='help_me_decide' ────────────
// The whole point of logging a decision (build step 3) — the next ask on the
// same subject finds this one first. Matched by full-text over the stored
// QUESTION (migrations/2026-11-12-b590-help-me-decide.sql's partial GIN
// index), falling back to the keyword ILIKE above when tsquery parses to
// nothing (a one- or two-letter question, or punctuation-only).
async function precedents(db, question) {
  const q = String(question || '').trim();
  if (!q) return [];
  // OR, not AND: plainto_tsquery ANDs every word, and two honest phrasings of
  // the same subject rarely share every word ("should we carry on with TV
  // time" vs "should a room default to TV time" shares TV/time/room but not
  // carry/on/default) — an AND query missed the fixture precedent outright
  // (measured, scripts/b590-decide-evals.js case B). Ranked OR over the
  // significant words, so the closest subject wins without requiring an
  // exact rephrasing.
  const words = keywords(q);
  if (!words.length) return [];
  const tsq = words.slice(0, 10).join(' | ');
  try {
    const { rows } = await db.query(
      `SELECT id, input_context, decision_made, decided_at, created_at,
              ts_rank_cd(to_tsvector('english', coalesce(input_context->>'question','')), to_tsquery('english', $1)) AS rank
         FROM decision_log
        WHERE category = 'help_me_decide'
          AND decided_by_staff_id = 1 AND decided_at IS NOT NULL AND undo_at IS NULL
          AND to_tsvector('english', coalesce(input_context->>'question','')) @@ to_tsquery('english', $1)
        ORDER BY rank DESC, coalesce(decided_at, created_at) DESC LIMIT 3`,
      [tsq]);
    if (!rows.length) return [];
    return rows.map((r) => {
      const dm = r.decision_made || {};
      const taken = dm.taken === false ? 'declined' : 'taken';
      return {
        source: 'precedent', label: `Wren's decision log — ${taken} ${ymd(r.decided_at || r.created_at)}`,
        date: ymd(r.decided_at || r.created_at), url: '/decision-log.html',
        text: clip(`Question asked before: "${String((r.input_context || {}).question || '').slice(0, 200)}". `
          + `Recommendation ${taken}: ${dm.recommendation || dm.summary || '(no recommendation text recorded)'}`
          + (Array.isArray(dm.reasons) && dm.reasons.length ? ` Reasons given then: ${dm.reasons.map((x) => x.text || x).join('; ')}` : '')),
      };
    });
  } catch (e) { console.error('[decide-sources] precedents failed:', e.message); return []; }
}

// ── 2. policy + EYFS statutory framework — eyfs_brain_v1 ────────────────────
// Covers BOTH named sources in one retrieval: eyfs_brain_v1 indexes the
// EYFS statutory framework AND the full text of ladn.policies (including the
// screen-time policy), per reference_which_vector_store_is_safe_for_whom.
async function policyAndEyfs(pool, question) {
  try {
    const r = await knowledgeLayers.retrieveLayer('eyfs', { pool }, question);
    return (r.chunks || []).map((c) => ({
      source: 'policy_eyfs', label: c.source_label, date: null, url: c.source_url,
      text: clip(c.text),
    }));
  } catch (e) { console.error('[decide-sources] policyAndEyfs failed:', e.message); return []; }
}

// ── 3. staffing & ratio — offratio_log + the current ratio config ──────────
async function staffingAndRatio(pool, question) {
  const out = [];
  try {
    const ratios = require('../services/ratio-engine');
    const r = await ratios.getRatios(pool);
    if (r) {
      out.push({
        source: 'ratio', label: `Wren's configured ratios, checked today (${ymd(new Date())})`, date: ymd(new Date()), url: '/rota.html',
        text: clip(`Configured ratios in use: ${JSON.stringify(r).slice(0, 500)} (this nursery's own settings, not the generic statutory minimum where it has chosen to run tighter).`),
      });
    }
  } catch (e) { console.error('[decide-sources] getRatios failed:', e.message); }
  try {
    const { rows } = await pool.query(
      `SELECT ol.date, ol.surplus_minutes, ol.account, ol.detail, r.name AS room_name
         FROM offratio_log ol LEFT JOIN rooms r ON r.id = ol.room_id
        WHERE ol.date >= CURRENT_DATE - INTERVAL '90 days'
        ORDER BY ol.date DESC LIMIT 6`);
    for (const row of rows) {
      out.push({
        source: 'staffing', label: `Staffing report — ${row.room_name || 'a room'}, ${ymd(row.date)}`, date: ymd(row.date), url: '/rota.html#offratio',
        text: clip(`${row.room_name || 'A room'} had ${row.surplus_minutes} spare staff-minutes on ${ymd(row.date)} — more staff on the floor than the ratio needed (over-staffed, not a ratio breach)`
          + (row.account ? ` — recorded reason: ${row.account}` : ' — no reason recorded yet')
          + (row.detail && row.detail.deficit_minutes ? `. The same day also had a ${row.detail.deficit_minutes}-minute shortfall elsewhere.` : '')),
      });
    }
  } catch (e) { console.error('[decide-sources] offratio_log failed:', e.message); }
  try {
    const { weeklyStaffing, defaultAcademicRange } = require('../services/staffing-weeks');
    const range = defaultAcademicRange();
    const weeks = await weeklyStaffing(pool, range.from, range.to);
    const latest = Array.isArray(weeks) ? weeks[weeks.length - 1] : null;
    if (latest) {
      out.push({
        source: 'staffing', label: `Weekly staffing — needed vs rota, week of ${latest.week_start || latest.weekStart || ''}`,
        date: latest.week_start || latest.weekStart || null, url: '/rota.html',
        text: clip(`Needed vs rostered hours, most recent published week: ${JSON.stringify(latest).slice(0, 500)}`),
      });
    }
  } catch (e) { console.error('[decide-sources] weeklyStaffing failed:', e.message); }
  return out;
}

// ── 4. occupancy & finance — src/lib/finance-facts.js, reused whole ─────────
// buildFinancialFacts() already states the PERIOD on every figure it quotes
// (b204's own rule) — one pre-cited block, not re-implemented here.
async function occupancyAndFinance(pool, question) {
  try {
    const { buildFinancialFacts } = require('./finance-facts');
    const block = await buildFinancialFacts(pool, question, { isManager: true });
    if (!block || !String(block).trim()) return [];
    return [{ source: 'finance', label: 'Wren live financial + occupancy figures', date: ymd(new Date()), url: '/finance.html', text: (() => { const t = String(block); return t.length > 4000 ? t.slice(0, 4000) + '…' : t; })() }];
  } catch (e) { console.error('[decide-sources] occupancyAndFinance failed:', e.message); return []; }
}

// ── 5. ladn.tasks — open/outstanding tasks matching the question's words ────
async function tasks(pool, question) {
  const words = keywords(question);
  if (!words.length) return [];
  try {
    const params = [];
    const where = ilikeAtLeast2(['t.title', 't.description', 't.context'], words, params);
    const { rows } = await pool.query(
      `SELECT t.id, t.title, t.description, t.status, t.due_date, s.preferred_name, s.first_name
         FROM tasks t LEFT JOIN staff s ON s.id = t.owner_staff_id
        WHERE t.archived_at IS NULL AND t.status NOT IN ('done','cancelled') AND (${where.where})
        ORDER BY ${where.score} DESC, t.due_date ASC NULLS LAST LIMIT 5`, params);
    return rows.map((r) => ({
      source: 'task', label: `Wren task #${r.id}${r.due_date ? ' — due ' + ymd(r.due_date) : ''}`, date: ymd(r.due_date), url: '/tasks.html',
      text: clip(`"${r.title}"${r.description ? ' — ' + r.description : ''} (status: ${r.status}, owner: ${r.preferred_name || r.first_name || 'unassigned'})`),
    }));
  } catch (e) { console.error('[decide-sources] tasks failed:', e.message); return []; }
}

// ── 6. inbox emails — ladn.comms_email_queue, keyword match ─────────────────
async function inboxEmails(pool, question) {
  const words = keywords(question);
  if (!words.length) return [];
  try {
    const params = [];
    const where = ilikeAtLeast2(['subject', 'snippet', 'body_text'], words, params);
    const { rows } = await pool.query(
      `SELECT id, received_at, from_name, from_email, subject, snippet
         FROM comms_email_queue WHERE (${where.where})
        ORDER BY ${where.score} DESC, received_at DESC LIMIT 5`, params);
    return rows.map((r) => ({
      source: 'email', label: `Inbox — "${clip(r.subject).slice(0, 80)}", ${ymd(r.received_at)}`, date: ymd(r.received_at), url: '/comms.html',
      text: clip(`From ${r.from_name || r.from_email}, ${ymd(r.received_at)}: ${r.snippet || r.subject}`),
    }));
  } catch (e) { console.error('[decide-sources] inboxEmails failed:', e.message); return []; }
}

// ── 7. parent messages — ladn.messages (in-app thread messages) ─────────────
async function parentMessages(pool, question) {
  const words = keywords(question);
  if (!words.length) return [];
  try {
    const params = [];
    const where = ilikeAtLeast2(['m.body'], words, params);
    const { rows } = await pool.query(
      `SELECT m.id, m.created_at, m.sender_type, m.body
         FROM messages m
        WHERE m.retracted_at IS NULL AND m.pending_review IS NOT TRUE AND COALESCE(m.ai_draft, false) = false
          AND NOT EXISTS (SELECT 1 FROM message_threads st WHERE st.id = m.thread_id AND st.recipient_type = 'staff_direct') -- b713: private
          AND (${where.where})
        ORDER BY ${where.score} DESC, m.created_at DESC LIMIT 5`, params);
    return rows.map((r) => ({
      source: 'parent_message', label: `Parent message, ${ymd(r.created_at)} (${r.sender_type})`, date: ymd(r.created_at), url: '/comms.html#messages',
      text: clip(r.body),
    }));
  } catch (e) { console.error('[decide-sources] parentMessages failed:', e.message); return []; }
}

// ── 8. James call tasks — ladn.phone_screens ─────────────────────────────────
async function jamesCalls(pool, question) {
  const words = keywords(question);
  if (!words.length) return [];
  try {
    const params = [];
    const where = ilikeAtLeast2(['reason', 'wanted_person', 'caller_name'], words, params);
    const { rows } = await pool.query(
      `SELECT id, created_at, caller_name, reason, decision, wanted_person
         FROM phone_screens WHERE (${where.where})
        ORDER BY ${where.score} DESC, created_at DESC LIMIT 5`, params);
    return rows.map((r) => ({
      source: 'james_call', label: `James call, ${ymd(r.created_at)}`, date: ymd(r.created_at), url: '/phone.html',
      text: clip(`${r.caller_name || 'A caller'} asked for ${r.wanted_person || 'the office'} about: ${r.reason || '(no reason captured)'}. Decision: ${r.decision || 'open'}.`),
    }));
  } catch (e) { console.error('[decide-sources] jamesCalls failed:', e.message); return []; }
}

async function tobyHistory(pool, question, user) {
  try {
    // b587 helpers, so the toby_history on/off switch and scope rules apply here too.
    if (!(await knowledgeLayers.hasLayer(user, 'admin', 'toby_history', pool))) return [];
    const historyScope = knowledgeLayers.tobyHistoryScope(user);
    if (!historyScope) return [];
    const r = await knowledgeLayers.retrieveLayer('toby_history', { pool, user, historyScope }, question);
    return (r.chunks || []).map((c) => ({
      source: 'toby_history', label: c.source_label, date: null, url: c.source_url,
      text: clip(c.text),
    }));
  } catch (e) { console.error('[decide-sources] tobyHistory failed:', e.message); return []; }
}

// ── 9b. wren-docs/decisions/*.md — direct filesystem fallback ───────────────
// toby_history_v1's ingest of wren-docs is (as of this build) a SAMPLE, not a
// completed run (b549 NOTES: ~14,800 chunks queued, only 39 embedded so far) —
// see NOTES "Coverage audit" for the honest state. This closes the gap WHERE
// THE DIRECTORY IS REACHABLE (the host, and any future container that mounts
// it — see NOTES "wren-docs not mounted into wren-ladn-dev"): a deterministic
// keyword scan over the real files, so a decision note is never missed just
// because the overnight ingest hasn't reached it yet.
function wrenDocsDir() {
  const candidates = [process.env.WREN_DOCS_DIR, '/app/wren-docs/decisions', '/app-docs/decisions'].filter(Boolean);
  const fs = require('fs');
  for (const c of candidates) { try { if (fs.statSync(c).isDirectory()) return c; } catch (_) { /* try next */ } }
  return null;
}
async function wrenDocsDecisions(question) {
  const dir = wrenDocsDir();
  if (!dir) return [];
  const words = keywords(question);
  if (!words.length) return [];
  const fs = require('fs');
  const path = require('path');
  let redact;
  try { redact = require('./secret-redact').redact; } catch (_) { redact = (s) => ({ text: s }); }
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
    const scored = [];
    for (const f of files) {
      let body;
      try { body = fs.readFileSync(path.join(dir, f), 'utf8'); } catch (_) { continue; }
      const hay = (f + ' ' + body).toLowerCase();
      let score = 0;
      for (const w of words) if (hay.includes(w)) score++;
      if (score > 0) scored.push({ f, body, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const dateOf = (f) => (/^(\d{4}-\d{2}-\d{2})/.exec(f) || [])[1] || null;
    return scored.slice(0, 3).map((s) => ({
      source: 'wren_docs', label: `wren-docs/decisions/${s.f}`, date: dateOf(s.f), url: null,
      text: clip(redact(s.body).text),
    }));
  } catch (e) { console.error('[decide-sources] wrenDocsDecisions failed:', e.message); return []; }
}

/**
 * Gather every source for one question. Each leg is independent and
 * swallows its own errors (see every function above) — one source being down
 * must never take the other eight down with it, same contract as
 * assistant.js's buildLiveFacts.
 * @param {object} ctx {req, user, portal, pool}
 * @param {string} question
 * @returns {Promise<Array>} Fact[]
 */
async function gatherFacts(ctx, question) {
  const pool = ctx.pool || getPool();
  const askCtx = { req: ctx.req, user: ctx.user, portal: ctx.portal, pool, question };
  const [prec, pol, staff, fin, tsk, mail, msg, james, hist, docs] = await Promise.all([
    precedents(pool, question),
    policyAndEyfs(pool, question),
    staffingAndRatio(pool, question),
    occupancyAndFinance(pool, question),
    tasks(pool, question),
    inboxEmails(pool, question),
    parentMessages(pool, question),
    jamesCalls(pool, question),
    tobyHistory(pool, question, ctx.user),
    wrenDocsDecisions(question),
  ]);
  // Our own policies by TITLE (policy_search's own matcher, through the real
  // endpoint) — a second pass over policyAndEyfs's full-text hit, because the
  // title matcher and the brain can each find what the other misses (ask-wren.js's
  // own "policy -> knowledge, the OTHER direction" note applies here too).
  let polTitle = [];
  try {
    const r = await askWrenKnowledge.policies(askCtx, question);
    if (r.ok && r.data && r.data.policy) {
      polTitle = [{
        source: 'policy_eyfs', label: `Policy — ${r.data.policy.title}`, date: ymd(r.data.policy.published_at), url: '/policies-workspace.html',
        text: clip(r.data.text || r.data.policy.summary || r.data.policy.title),
      }];
    }
  } catch (e) { console.error('[decide-sources] policy title match failed:', e.message); }

  return [...prec, ...pol, ...polTitle, ...staff, ...fin, ...tsk, ...mail, ...msg, ...james, ...hist, ...docs];
}

module.exports = {
  gatherFacts, precedents, policyAndEyfs, staffingAndRatio, occupancyAndFinance,
  tasks, inboxEmails, parentMessages, jamesCalls, tobyHistory, wrenDocsDecisions,
  keywords, wrenDocsDir,
};
