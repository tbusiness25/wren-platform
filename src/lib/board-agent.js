'use strict';
/**
 * board-agent.js — 24 Dec 2026. Everything the assistant may do on the board, and nothing else.
 *
 * It can: claim one card, keep its claim alive, ask for facts, say what sort of card it is, write a brief with drafts, leave a note, ask a
 * question, hand the card back. It CANNOT send, pay, publish, tick, or close: there is no function here that writes tasks.status, the
 * review queue, an invoice, a pay pack, an email or a message. (scripts/board/test-no-tap.js proves it on every route.)
 *
 * THE BRIEF IS CHECKED, NOT TRUSTED. The model cites facts by number. The source, date and link on the card are copied from the fact the
 * server gave it; a line that cites nothing is dropped; a "rule" that does not cite a rule is moved to background; a figure that is not in
 * its source is marked for the reader to check; words that recommend are taken out of the choices (he decides first).
 */
const crypto = require('crypto');
const K = require('./board-kanban');
const G = require('./board-guard');
const C = require('./board-context');
const TB = require('./task-board');
const S = require('./board-brief');

const CLAIM_MIN = 15, MAX_FAILURES = 2;
const PROFILES = ['worker', 'hermes'];
const clip = C.clip;
const long = (s, n) => { const t = String(s == null ? '' : s).replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

const TASK_COLS = `t.id, t.title, t.description, t.context, t.background, t.done_looks_like, t.status, t.priority, t.area, t.action_kind, t.tags, t.owner_staff_id, t.created_by, t.created_at, t.due_date,
  t.hard_deadline, t.source, t.linked_to, t.linked_id, t.stuck_kind, t.claude_state, t.archived_at, t.board_status, t.board_kind, t.board_block_kind, t.board_reason, t.board_wake_at, t.board_failures, t.parent_task_id`;

async function loadCard(db, id) {
  const { rows: [t] } = await db.query(`SELECT ${TASK_COLS} FROM tasks t WHERE t.id = $1 AND t.archived_at IS NULL`, [Number(id) || 0]);
  return t || null;
}
/** Everything the assistant would read on a card, for the "may it have this one" check. */
async function allText(db, t) {
  const { rows } = await db.query('SELECT body FROM task_comments WHERE task_id = $1 ORDER BY id DESC LIMIT 30', [t.id]);
  return [t.title, t.description, t.context, t.background, t.done_looks_like, ...rows.map((r) => r.body)].filter(Boolean).join('\n');
}
/** The one person whose card this is, or null when it is shared: then no private source is read for it. */
async function soleOwner(db, t) {
  const { rows } = await db.query(`SELECT DISTINCT staff_id FROM task_assignees WHERE task_id = $1 AND status <> 'done'`, [t.id]);
  const ids = new Set(rows.map((r) => Number(r.staff_id)));
  if (t.owner_staff_id) ids.add(Number(t.owner_staff_id));
  if (ids.size !== 1) return null;
  const id = [...ids][0];
  return (await TB.boardStaffIds(db)).includes(id) ? id : null;
}

/** A claim that ran out (the worker stopped, the machine restarted) counts as a failed try and the card goes back where it was. */
async function sweep(db) {
  const { rows } = await db.query(`UPDATE task_board_runs SET status = 'ended', ended_at = now(), outcome = 'timed_out', error = 'no sign of life for ${CLAIM_MIN} minutes' WHERE ended_at IS NULL AND claim_expires < now() RETURNING task_id, metadata`);
  for (const r of rows) await putBack(db, r.task_id, r.metadata, { failed: true });
  return rows.length;
}
async function putBack(db, taskId, meta, { failed }) {
  const { rows: [t] } = await db.query(`UPDATE tasks SET board_failures = board_failures + $2, board_status = CASE WHEN board_failures + $2 >= ${MAX_FAILURES} THEN 'todo' ELSE $3 END,
      board_reason = CASE WHEN board_failures + $2 >= ${MAX_FAILURES} THEN 'The assistant tried twice and could not prepare this one.' ELSE board_reason END, board_changed_at = now()
      WHERE id = $1 AND board_status = 'running' RETURNING board_failures`, [taskId, failed ? 1 : 0, (meta && meta.was) || 'ready']);
  if (t && t.board_failures >= MAX_FAILURES) await K.hist(db, taskId, null, 'board_assistant_gave_up', { failures: t.board_failures });
}
async function doneToday(db) {
  const { rows: [r] } = await db.query(`SELECT count(*)::int AS n FROM task_board_runs WHERE profile = 'worker' AND COALESCE(outcome,'') NOT IN ('released','taken_back')
      AND started_at >= (date_trunc('day', now() AT TIME ZONE 'Europe/London') AT TIME ZONE 'Europe/London')`);
  return r.n;
}

/** Cards it may take: those given to it first, then (if it may choose) the ones with a date, then decisions, then the rest. */
async function candidates(db, { picks, taskId = null, limit = 25 }) {
  const ids = await TB.boardStaffIds(db, { fresh: true });
  if (!ids.length) return [];
  const { rows } = await db.query(`SELECT ${TASK_COLS} FROM tasks t
     WHERE t.archived_at IS NULL AND t.status = 'open' AND COALESCE(t.action_kind,'') <> 'claude' AND t.claude_state IS NULL AND t.board_failures < ${MAX_FAILURES}
       AND NOT EXISTS (SELECT 1 FROM task_board_runs r WHERE r.task_id = t.id AND r.ended_at IS NULL)
       AND ${TB.SCOPE_SQL}
       AND ($2::int IS NULL OR t.id = $2)
       AND (t.board_status = 'ready' OR ($3 AND t.parent_task_id IS NULL AND t.board_kind IS NULL AND COALESCE(t.board_status,'todo') IN ('todo','triage') AND t.stuck_kind IS NULL
            AND COALESCE(t.action_kind,'') <> 'waiting' AND COALESCE(t.source,'') NOT IN ('review','signoff') AND NOT ('review' = ANY(COALESCE(t.tags,'{}')))
            AND NOT EXISTS (SELECT 1 FROM task_briefs b WHERE b.task_id = t.id)))
     ORDER BY (t.board_status = 'ready') DESC NULLS LAST, LEAST(t.hard_deadline, t.due_date) ASC NULLS LAST, (t.action_kind = 'decide') DESC NULLS LAST,
              (CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END), t.id DESC LIMIT ${Number(limit)}`, [ids, taskId, !!picks]);
  return rows;
}

/**
 * Take one card. Returns { card, run_id, lock } or { none: why }. Cards it may not read are marked for a person on the way past, unread.
 */
async function claim(db, { profile = 'worker', taskId = null } = {}) {
  if (!PROFILES.includes(profile)) throw err(400, 'Unknown profile.');
  const s = await K.settings(db);
  if (!s.assistant) throw err(409, 'The assistant is switched off.', 'off');
  await sweep(db);
  if (profile === 'worker' && s.daily_max > 0 && await doneToday(db) >= s.daily_max) return { none: 'daily_max' };
  if (s.daily_max === 0) return { none: 'daily_max' };
  let names;
  try { names = await G.names(db); } catch (_) { throw err(503, 'The name list cannot be read, so nothing is handed out.', 'no_names'); }
  for (let round = 0; round < 4; round++) {
    const rows = await candidates(db, { picks: s.picks || !!taskId, taskId });
    if (!rows.length) return { none: taskId ? 'not_available' : 'nothing_to_do' };
    let skipped = 0;
    for (const t of rows) {
      const no = G.offLimits(t, await allText(db, t));
      if (no) {
        skipped++;
        await db.query(`UPDATE tasks SET board_kind = 'person_only', board_reason = $2, board_status = CASE WHEN board_status = 'ready' THEN 'todo' ELSE board_status END, board_changed_at = now() WHERE id = $1`, [t.id, no.why]);
        await K.hist(db, t.id, null, 'board_left_to_a_person', { why: no.key });
        continue;
      }
      const lock = crypto.randomBytes(12).toString('hex');
      const c = await db.connect();
      let run = null;
      try {
        await c.query('BEGIN');
        const { rows: [now] } = await c.query(`SELECT id, board_status FROM tasks WHERE id = $1 AND status = 'open' AND board_status IS NOT DISTINCT FROM $2 FOR UPDATE SKIP LOCKED`, [t.id, t.board_status]);
        if (now) {
          run = (await c.query(`INSERT INTO task_board_runs (task_id, profile, claim_lock, claim_expires, last_heartbeat_at, metadata) VALUES ($1,$2,$3, now() + interval '${CLAIM_MIN} minutes', now(), $4::jsonb)
              ON CONFLICT DO NOTHING RETURNING id`, [t.id, profile, lock, JSON.stringify({ was: t.board_status || (K.statusOf(t) === 'triage' ? 'triage' : 'todo') })])).rows[0] || null;
          if (run) await c.query(`UPDATE tasks SET board_status = 'running', board_reason = NULL, board_block_kind = NULL, board_changed_at = now() WHERE id = $1`, [t.id]);
        }
        await c.query(run ? 'COMMIT' : 'ROLLBACK');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      if (!run) {
        const { rows: [busy] } = await db.query('SELECT task_id FROM task_board_runs WHERE profile = $1 AND ended_at IS NULL', [profile]);
        if (busy) throw err(409, `One card at a time: finish or release task ${busy.task_id} first.`, 'one_at_a_time');
        continue;                                             // somebody else took it in the same moment
      }
      await K.hist(db, t.id, null, 'board_claimed', { profile, run_id: Number(run.id) });
      return { run_id: Number(run.id), lock, card: await cardFor(db, t, names), web: s.web };
    }
    if (!skipped) return { none: 'nothing_to_do' };
  }
  return { none: 'nothing_to_do' };
}

/** The card as the assistant sees it: names blanked. */
async function cardFor(db, t, names) {
  const { rows } = await db.query(`SELECT body, created_at, author_id, author_name FROM task_comments WHERE task_id = $1 ORDER BY id DESC LIMIT 6`, [t.id]);
  const b = (x, n) => long(G.blank(x, names), n);
  const last = await S.latestBrief(db, t.id);
  return { id: t.id, title: b(t.title, 300), detail: b(t.description, 2600), done_looks_like: b(t.done_looks_like, 500), area: t.area, action_kind: t.action_kind, priority: t.priority,
    due: C.ymd(t.hard_deadline || t.due_date), hard_deadline: !!t.hard_deadline, made_on: C.ymd(t.created_at),
    notes: rows.reverse().map((r) => ({ on: C.ymd(r.created_at), by: r.author_id ? 'a person' : (r.author_name || 'Wren'), text: b(r.body, 700) })),
    last_time: last ? { version: last.version, mark: last.mark, note: b(last.mark_note, 400), what_this_is: last.what_this_is } : null };
}

/** The live claim behind a lock, or a refusal. Every write below starts here. */
async function live(db, { task_id, lock }) {
  const { rows: [r] } = await db.query(`SELECT id, task_id, profile, metadata FROM task_board_runs WHERE task_id = $1 AND claim_lock = $2 AND ended_at IS NULL AND claim_expires > now()`, [Number(task_id) || 0, String(lock || '')]);
  if (!r) throw err(409, 'You no longer have this card: a person took it back, or your claim ran out. Stop work on it.', 'lost_claim');
  return r;
}
async function heartbeat(db, a) {
  const r = await live(db, a);
  await db.query(`UPDATE task_board_runs SET last_heartbeat_at = now(), claim_expires = now() + interval '${CLAIM_MIN} minutes' WHERE id = $1`, [r.id]);
  return { ok: true };
}
const meta = (db, runId, patch) => db.query('UPDATE task_board_runs SET metadata = metadata || $2::jsonb WHERE id = $1', [runId, JSON.stringify(patch)]);

/** What sort of card it is. Fills an EMPTY area or kind; never changes one a person has set. */
async function sort(db, a) {
  const r = await live(db, a);
  const kind = K.BOARD_KINDS.includes(a.board_kind) ? a.board_kind : 'can_prepare';
  const area = K.AREAS.includes(a.area) ? a.area : null;
  const act = ['do', 'decide', 'waiting'].includes(a.action_kind) ? a.action_kind : null;
  const { rows: [t] } = await db.query(`UPDATE tasks SET board_kind = $2, area = COALESCE(NULLIF(area,''), $3), action_kind = COALESCE(NULLIF(action_kind,''), $4) WHERE id = $1 RETURNING area, action_kind`, [r.task_id, kind, area, act]);
  await meta(db, r.id, { sort: { board_kind: kind, area, action_kind: act, why: clip(a.why, 200) } });
  await K.hist(db, r.task_id, null, 'board_sorted', { board_kind: kind, area: t.area, action_kind: t.action_kind });
  return { ok: true, board_kind: kind, area: t.area, action_kind: t.action_kind };
}

/** Look things up for this card. The numbered facts are kept on the run: they are the only thing a brief may cite. */
async function gather(db, a) {
  const r = await live(db, a);
  const t = await loadCard(db, r.task_id);
  const names = await G.names(db);
  const s = await K.settings(db);
  const queries = (Array.isArray(a.queries) ? a.queries : []).map((q) => G.blank(clip(q, 160), names)).filter(Boolean).slice(0, 3);
  const got = await C.gather(db, t, { queries, nameSet: names, webOn: s.web, staffId: await soleOwner(db, t) });
  await meta(db, r.id, { queries, facts: got.facts, private_to: got.private_to, looked: got.looked });
  return { facts: got.facts.map((f) => ({ n: f.n, kind: f.kind, source: f.source, date: f.date, text: f.text })), looked: got.looked, today: C.ymd(new Date()) };
}

// ── checking what it wrote ───────────────────────────────────────────────────────────────────────────────────
const RULE_KINDS = new Set(['rule', 'guide', 'web']);
/** A policy or a law is a rule. Our manuals hold rules AND plain records ("the roof was being looked at in March"): a line from one is a rule only if it lays something down. */
const LAYS_DOWN = /\b(must|should|never|always|only|at least|no more than|not allowed|ha(?:s|ve) to|requires?|required|needs? to|policy)\b/i;
const isRule = (l) => RULE_KINDS.has(l.kind) && (l.kind !== 'guide' || /^(?:policy|dfe|eyfs|the employee handbook)\b/i.test(l.source) || LAYS_DOWN.test(l.text));
/** A letter to the council, whatever the assistant called it. */
const TO_COUNCIL = /\bto (?:the )?(?:\w+ )?(?:council|local authority|ofsted|hmrc)\b/i;
const STEPS = ['children', 'law', 'families', 'staff', 'money'];
const VERDICT = /\b(i(?:'d| would)? (?:recommend|suggest|advise)|we (?:recommend|suggest|should)|(?:is|are|would be|seems?) (?:the )?(?:best|better|preferred|preferable|safest|most sensible|recommended)(?: (?:option|choice|way))?|recommended(?: option)?|best option|you should (?:choose|pick|go))\b/i;
const strip = (s) => String(s || '').split(/(?<=[.!?])\s+/).filter((x) => !VERDICT.test(x)).join(' ').trim();
const tokens = (s) => String(s || '').toLowerCase().replace(/(\d),(?=\d{3}\b)/g, '$1').match(/\d+(?:\.\d+)?/g) || [];
/** Figures in `text` that are in neither its source nor the card. One-digit numbers are ordinary words unless they carry £ or %. */
function unsupported(text, ground) {
  const have = new Set(tokens(ground).flatMap((x) => [x, x.replace(/\.0+$/, ''), String(parseFloat(x))]));
  const clean = String(text || '').replace(/(\d),(?=\d{3}\b)/g, '$1');
  const out = [];
  for (const m of clean.matchAll(/(£\s?)?(\d+(?:\.\d+)?)(\s?%|p\b|pm\b|am\b)?/g)) {
    const n = m[2];
    if (n.length < 2 && !m[1] && !/%/.test(m[3] || '')) continue;
    if (!have.has(n) && !have.has(String(parseFloat(n)))) out.push(m[0].trim().replace(/\d{4,}/, (d) => (m[1] ? Number(d).toLocaleString('en-GB') : d)));
  }
  return [...new Set(out)].slice(0, 8);
}
/** "It has been sent": words that say something was DONE, where neither the card nor anything it read says so. The assistant can do none of these. */
const DID = /\b(?:have|has|had|having|'ve|was|were|been|is|are)\s+(?:\w+\s+){0,2}?(sent|emailed|e-mailed|texted|posted|published|paid|refunded|booked|ordered|bought|cancelled|approved|signed|submitted|rung|called|phoned|closed|agreed|confirmed)\b/gi;
function claims(text, ground) {
  const g = String(ground || '').toLowerCase();
  return [...new Set([...String(text || '').matchAll(DID)].map((m) => m[1].toLowerCase()).filter((w) => !new RegExp(`\\b${w}\\b`).test(g)))].slice(0, 4);
}
/** "We have asked our contractor": something WE are said to have done, in a draft, that nothing on the card says. */
const WE_DID = /\b(?:we|I)(?:'ve| have)(?: already| now)? (asked|arranged|contacted|spoken|told|reported|checked|decided|ordered|spoke)\b/gi;
const weDid = (text, ground) => [...String(text || '').matchAll(WE_DID)].map((m) => m[1].toLowerCase()).filter((w) => !new RegExp(`\\b${w}\\b`, 'i').test(String(ground || '')));
/** The opening lines are about the card, never about the assistant: anything it says of itself, or claims was done, goes. */
const honest = (text, ground) => String(text || '').replace(/\{[^{}]*\}/g, '').split(/(?<=[.!?])\s+/).filter((x) => x && !/\bI(?:'ve|'ll|'m)?\b/.test(x) && !claims(x, ground).length).join(' ').trim();
const LINKS = /\b(?:https?:\/\/|www\.)\S+/gi;
const words = (s) => new Set(String(s || '').toLowerCase().match(/[a-z]{4,}/g) || []);
/** Does the line share enough with the fact it cites to be about the same thing? */
function related(text, fact) { const a = words(text), b = words(`${fact.text} ${fact.source}`); if (a.size < 4) return true; let n = 0; for (const w of a) if (b.has(w) || b.has(w.replace(/s$/, '')) || b.has(w + 's')) n++; return n / a.size >= 0.25; }

const PLACEHOLDER = /^(?:null|none|n\/a|na|nothing|unknown|-|\.\.\.)$/i;
/** @returns the brief as it will be stored, plus what was taken out. */
function check(raw, { facts, card, names }) {
  const byN = new Map(facts.map((f) => [f.n, f]));
  const cardText = facts.filter((f) => f.kind === 'card').map((f) => f.text).join(' ') + ' ' + card.title + ' ' + (card.description || '') + ' ' + (C.ymd(card.due_date) || '') + ' ' + (C.ymd(card.hard_deadline) || '');
  const removed = { uncited: 0, unrelated: 0, verdict: 0, claims: 0 }, ground = facts.map((f) => `${f.text} ${f.date || ''}`).join(' ') + ' ' + cardText;
  const b = (s, n) => { const t = long(G.blank(String(s == null ? '' : s).replace(/\s*[[(](?:facts?\s*)?\d+(?:\s*,\s*\d+)*[\])]/gi, ''), names), n); return PLACEHOLDER.test(t) ? '' : t; };
  const arr = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const line = (x) => {
    const text = b(x && (x.text || x.what || x), 420).replace(/^\s*\[?\d{1,2}[\].)]\s+(?=\S)/, ''), f = byN.get(Number(x && x.fact));
    if (!text) return null;
    if (!f) { removed.uncited++; return null; }
    if (!related(text, f)) { removed.unrelated++; return null; }
    if (claims(text, `${f.text} ${cardText}`).length) { removed.claims++; return null; }
    const chk = unsupported(text, `${f.text} ${f.date || ''} ${f.source}` + ' ' + cardText);
    return { text, source: f.source, date: f.date, url: f.url, kind: f.kind, n: f.n, ...(chk.length ? { check: chk } : {}) };
  };
  const uniq = (list) => { const seen = new Set(); return list.filter((x) => { const k = x.text.toLowerCase().slice(0, 60); if (seen.has(k)) return false; seen.add(k); return true; }); };
  const background = [], rules = [];
  for (const x of arr(raw.rules)) { const l = line(x); if (l && (isRule(l) || l.kind !== 'card')) (isRule(l) ? rules : background).push(l); }
  for (const x of arr(raw.background)) { const l = line(x); if (l && l.kind !== 'card') (isRule(l) ? rules : background).push(l); }   // a policy or a law is a rule, wherever it was put
  // what the rule itself says, in its own words, beside the assistant's sentence: the reader can see both
  for (const r of rules) r.quote = clip(byN.get(r.n).text, 420);
  const options = arr(raw.options).slice(0, 3).map((o) => {
    const title = b(o && o.title, 140); if (!title) return null;
    const all = b(o.means || o.what_happens, 400), means = strip(all); if (means !== all) removed.verdict++;
    const weighs = STEPS.map((k) => { const v = strip(b(o[k] || (o.weighs && o.weighs[k]), 260)); return v ? { step: k, text: v } : null; }).filter(Boolean);
    const chk = unsupported([means, ...weighs.map((w) => w.text)].join(' '), facts.map((f) => f.text + ' ' + (f.date || '')).join(' '));
    return { title: title.replace(/\s*\((?:recommended|best)[^)]*\)/i, ''), means, weighs, ...(chk.length ? { check: chk } : {}) };
  }).filter(Boolean);
  const drafts = arr(raw.drafts).slice(0, 2).map((d) => {
    const body = b(d && d.body, 6000); if (body.length < 40) return null;
    let audience = Object.prototype.hasOwnProperty.call(S.AUDIENCES, d.audience) ? d.audience : 'internal';
    if (audience === 'families' && TO_COUNCIL.test(String(d.title || ''))) audience = 'council';
    const okLinks = body.replace(LINKS, (u) => (facts.some((f) => (f.url || '').includes(u.replace(/[).,;]+$/, '')) || f.text.includes(u)) ? u : '[link to check]'));
    const chk = unsupported(okLinks, ground), says = [...new Set([...claims(okLinks, ground), ...weDid(okLinks, ground)])];
    return { audience, title: b(d.title, 140) || clip(card.title, 120), body: okLinks, ...(chk.length ? { check: chk } : {}), ...(says.length ? { claims: says } : {}) };
  }).filter(Boolean);
  const all = b(raw.what_this_is, 700), what = honest(all, ground); if (what !== all) removed.claims++;
  return { what_this_is: what.length >= 20 ? what : `The card says: ${clip(card.title, 200)}. The assistant did not say anything useful about it.`, background: uniq(background).slice(0, 5), rules: uniq(rules).slice(0, 4), options: options.length >= 2 ? options : [], drafts,
    missing: arr(raw.missing).map((m) => b(m, 220)).filter(Boolean).slice(0, 4), question: b(raw.question, 400) || null, removed };
}

/** Store a brief as the next version. The claim must be live; the facts come from the run, not from the caller. */
async function brief(db, a) {
  const r = await live(db, a);
  const facts = Array.isArray(r.metadata.facts) ? r.metadata.facts : [];
  if (!facts.length) throw err(409, 'Look things up first: a brief may only use what was found.', 'no_facts');
  const t = await loadCard(db, r.task_id), names = await G.names(db);
  const c = check(a.brief && typeof a.brief === 'object' ? a.brief : {}, { facts, card: t, names });
  if (c.what_this_is.length < 20) throw err(422, 'The brief does not say what the card is.', 'empty_brief');
  const no = G.offLimits(t, [c.what_this_is, ...c.drafts.map((d) => d.body)].join('\n'));
  if (no) {
    // Once is enough. Trying again until some wording gets through would be the assistant working a card it may not have.
    await db.query(`UPDATE tasks SET board_status = 'todo', board_kind = 'person_only', board_reason = $2, board_changed_at = now(), updated_at = now() WHERE id = $1 AND board_status = 'running'`, [t.id, no.why]);
    await db.query(`UPDATE task_board_runs SET status = 'ended', ended_at = now(), outcome = 'blocked', summary = 'left to a person', metadata = metadata - 'facts' WHERE id = $1`, [r.id]);
    await K.hist(db, t.id, null, 'board_left_to_a_person', { why: no.key });
    throw err(422, no.why + ' The card is back with a person. Stop work on it.', 'off_limits');
  }
  const model = clip(a.model, 80) || null;
  const { rows: [row] } = await db.query(`INSERT INTO task_briefs (task_id, run_id, version, what_this_is, background, rules, options, drafts, missing, question, model, private_to, made_by)
      SELECT $1, $2, COALESCE(max(version), 0) + 1, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11, $12 FROM task_briefs WHERE task_id = $1 RETURNING id, version`,
  [t.id, r.id, c.what_this_is, JSON.stringify(c.background), JSON.stringify(c.rules), JSON.stringify(c.options), JSON.stringify(c.drafts), JSON.stringify(c.missing), c.question, model, r.metadata.private_to || null, r.profile]);
  await meta(db, r.id, { brief_id: Number(row.id), removed: c.removed });
  return { ok: true, version: row.version, kept: { background: c.background.length, rules: c.rules.length, options: c.options.length, drafts: c.drafts.length }, removed: c.removed };
}

/** Leave a note. Words only; names blanked. */
async function note(db, a) {
  const r = await live(db, a);
  const text = long(G.blank(a.text, await G.names(db)), 1500);
  if (!text) throw err(400, 'Say something.');
  await K.say(db, r.task_id, null, text);
  return { ok: true };
}

/**
 * Give the card back: to = 'review' (prepared, needs a brief), 'person' (only a person can do it) or 'question' (needs an answer first).
 * There is no 'done'.
 */
async function handBack(db, a) {
  const r = await live(db, a);
  const t = await loadCard(db, r.task_id);
  let status, block = null, reason = null, kind = null;
  if (a.to === 'review') {
    if (!r.metadata.brief_id) throw err(409, 'Write the brief first.', 'no_brief');
    status = 'review';
  } else if (a.to === 'person') { status = 'todo'; kind = 'person_only'; reason = clip(G.blank(a.reason, await G.names(db)), 300) || null; }
  else if (a.to === 'question') {
    reason = clip(G.blank(a.question, await G.names(db)), 400);
    if (reason.length < 8) throw err(400, 'What is the question?');
    status = 'blocked'; block = 'needs_input';
  } else throw err(400, 'Hand a card back to review, person or question.', 'bad_target');
  const { rowCount } = await db.query(`UPDATE tasks SET board_status = $2, board_block_kind = $3, board_reason = $4, board_kind = COALESCE($5, board_kind), board_failures = 0, board_changed_at = now(), updated_at = now()
      WHERE id = $1 AND board_status = 'running'`, [t.id, status, block, reason, kind]);
  if (!rowCount) throw err(409, 'You no longer have this card.', 'lost_claim');
  await db.query(`UPDATE task_board_runs SET status = 'ended', ended_at = now(), outcome = $2, summary = $3 WHERE id = $1`, [r.id, a.to === 'question' ? 'blocked' : 'completed', clip(reason || a.to, 300)]);
  if (a.to === 'question') await K.say(db, t.id, null, `Question: ${reason}`);
  await K.hist(db, t.id, null, 'board_handed_back', { to: a.to, run_id: Number(r.id) });
  return { ok: true, column: K.labelOf(K.OF_STATUS[status]) };
}
/** Let go of a card without finishing. A pause because people need the model is not a failure. */
async function release(db, a) {
  const r = await live(db, a);
  const failed = a.reason !== 'busy';
  await db.query(`UPDATE task_board_runs SET status = 'ended', ended_at = now(), outcome = $2, error = $3 WHERE id = $1`, [r.id, failed ? 'failed' : 'released', failed ? clip(a.error, 300) : null]);
  await putBack(db, r.task_id, r.metadata, { failed });
  return { ok: true };
}

/** A short list for Hermes's chat: numbers, columns and dates, names blanked. */
async function list(db, { column = null, limit = 15 } = {}) {
  const ids = await TB.boardStaffIds(db), names = await G.names(db);
  if (!ids.length) return { counts: {}, cards: [] };
  const { rows } = await db.query(`SELECT ${TASK_COLS} FROM tasks t WHERE t.archived_at IS NULL AND t.status IN ('open','in_progress') AND COALESCE(t.action_kind,'') <> 'claude' AND t.parent_task_id IS NULL AND ${TB.SCOPE_SQL}
     ORDER BY LEAST(t.hard_deadline, t.due_date) ASC NULLS LAST, t.id DESC LIMIT 3000`, [ids]);
  const counts = {}, out = [];
  for (const t of rows) {
    const c = K.columnOf(t); if (!c) continue;
    counts[c] = (counts[c] || 0) + 1;
    if ((!column || c === column) && out.length < Math.min(40, Number(limit) || 15)) {
      const no = G.offLimits(t, `${t.title}\n${t.description || ''}`);
      out.push({ id: t.id, column: c, title: no ? 'A card for a person only' : clip(G.blank(t.title, names), 140), area: t.area, due: C.ymd(t.hard_deadline || t.due_date), waiting_for: c === 'waiting' && !no ? clip(G.blank(t.board_reason, names), 140) || null : null });
    }
  }
  return { counts, cards: out };
}
/** One card for Hermes's chat, with its brief in short. Never a private brief, never an off-limits card. */
async function read(db, id) {
  const t = await loadCard(db, id);
  if (!t) throw err(404, 'No such card.');
  const ids = await TB.boardStaffIds(db);
  const { rows: [on] } = await db.query(`SELECT 1 AS x FROM tasks t WHERE t.id = $2 AND ${TB.SCOPE_SQL}`, [ids, t.id]);
  if (!on) throw err(404, 'No such card.');
  const no = G.offLimits(t, await allText(db, t));
  if (no) return { id: t.id, column: K.columnOf(t), for_a_person: no.why };
  const names = await G.names(db);
  const b = await S.latestBrief(db, t.id);
  return Object.assign(await cardFor(db, t, names), { column: K.columnOf(t), waiting_for: clip(G.blank(t.board_reason, names), 200) || null,
    brief: !b ? null : b.private_to ? { private: 'This brief uses somebody\'s own mail or notes. Read it in Roost.' }
      : { what_this_is: b.what_this_is, rules: b.rules.map((x) => `${x.text} (${x.source})`), background: b.background.map((x) => `${x.text} (${x.source}${x.date ? ', ' + x.date : ''})`), choices: b.options.map((o) => o.title), drafts: b.drafts.map((d) => d.title), missing: b.missing } });
}
async function status(db) {
  const s = await K.settings(db);
  const out = { on: s.assistant, picks: s.picks, web: s.web, daily_max: s.daily_max, done_today: s.assistant ? await doneToday(db) : 0 };
  Object.assign(out, await require('./ai-activity').busy(db, { quietMinutes: s.quiet_minutes }));
  const ai = require('./ai-models');
  try { await ai.ready(db); } catch (_) { /* the default below */ }
  out.model = ai.modelFor('task_helper'); out.num_ctx = ai.ctxFor(out.model);
  return out;
}
module.exports = { claims, claim, heartbeat, sort, gather, brief, note, handBack, release, list, read, status, sweep, check, unsupported, loadCard, allText, soleOwner, candidates, doneToday, PROFILES, CLAIM_MIN };
