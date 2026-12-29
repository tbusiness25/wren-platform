'use strict';
/**
 * hide-names.js — 26 Dec 2026. Behind Roost → Hide names: a piece of writing in, a safe version out, and the real names back into the answer.
 *
 * The finding and swapping is pseudonymise.js. This file adds: who is on the nursery's list, where the swap list is kept (encrypted, tied to
 * the person who made it, gone after KEEP_HOURS), the second check by our own model, the warnings, and reading a dropped file.
 *
 * NOTHING HERE SENDS ANYTHING OUTSIDE. The only network call is to our own model on our own machine, behind sovereign-model's guard.
 * NOTHING HERE LOGS a word of the text, a name, a swap or an error message (a message can carry a piece of the text): codes and counts only.
 * The text itself is never stored. The page keeps it and sends it again.
 */
const crypto = require('crypto');
const path = require('path');
const P = require('./pseudonymise');
const { encrypt, decrypt } = require('./field-crypto');

const MAX_CHARS = 60000, MAX_FILE = 10 * 1024 * 1024, KEEP_HOURS = 72, MAX_LIVE = 30;
const NAMESPACE = 'hide-names';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refuse = (status, code, message) => Object.assign(new Error(code), { status, code, plain: message });

// ── the nursery's own list ──────────────────────────────────────────────────
/** Everybody Wren holds. to_jsonb(...)->>'x' reads a column some editions do not have as nothing, instead of failing. */
async function peopleFor(db) {
  const q = async sql => { try { return (await db.query(sql)).rows; } catch (_) { return []; } };
  const j = (t, cols, where = '') => q(`SELECT ${cols.map(c => `to_jsonb(t)->>'${c}' AS ${c}`).join(', ')} FROM ${t} t ${where}`);
  const [kids, staff, contacts, about, enq, wait] = await Promise.all([
    j('children', ['first_name', 'last_name', 'preferred_name', 'middle_name', 'middle_names', 'preferred_forename', 'preferred_surname', 'former_surname']),
    j('staff', ['first_name', 'last_name', 'preferred_name', 'emergency_contact_name']),
    j('contacts', ['full_name']),
    j('child_about_me', ['nickname']),
    j('enquiries', ['child_first_name', 'child_last_name', 'parent_name']),
    j('waiting_list', ['child_first_name', 'child_last_name', 'parent_name']),
  ]);
  if (!kids.length && !staff.length) throw refuse(503, 'no_list', 'Wren could not read its list of names, so nothing was checked. Try again in a minute.');
  const people = [], tidy = s => String(s || '').replace(/\([^)]*\)/g, ' ').trim();
  for (const c of kids) people.push({ kind: 'child', first: tidy(c.first_name), last: tidy(c.last_name), also: [c.preferred_name, c.middle_name, c.middle_names, c.preferred_forename].map(tidy).filter(Boolean) }, { kind: 'child', last: tidy(c.preferred_surname) }, { kind: 'child', last: tidy(c.former_surname) });
  for (const s of staff) people.push({ kind: 'staff', first: tidy(s.first_name), last: tidy(s.last_name), also: [tidy(s.preferred_name)].filter(Boolean) }, { kind: 'contact', full: tidy(s.emergency_contact_name) });
  for (const c of contacts) people.push({ kind: 'contact', full: tidy(c.full_name) });
  for (const a of about) if (tidy(a.nickname).split(/\s+/).length <= 2) people.push({ kind: 'child', also: [tidy(a.nickname)].filter(Boolean) });
  for (const e of enq.concat(wait)) people.push({ kind: 'child', first: tidy(e.child_first_name), last: tidy(e.child_last_name) }, { kind: 'contact', full: tidy(e.parent_name) });
  return people;
}
/** The setting's own name and address: they point at the nursery, and so at the children in it. */
async function settingWords(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = ANY($1)`, [['nursery_name', 'school_name', 'setting_name', 'nursery_address', 'invoice_nursery_name', 'invoice_nursery_address']]);
    const out = new Set();
    for (const r of rows) { let v = String(r.value || ''); if (/^"/.test(v)) { try { v = JSON.parse(v); } catch (_) { /* keep as it is */ } }
      v = String(v).trim(); if (v.length < 6 || v.length > 200) continue;
      if (/[\n,]/.test(v)) out.add(v.split(/[\n,]/)[0].trim()); else { out.add(v); const short = v.replace(/\s+(?:day nursery|nursery school|nursery|pre-?school|primary school|school|ltd|limited)\.?$/i, '').trim(); if (/\s/.test(short) && short.length >= 6) out.add(short); } }
    return [...out].filter(v => v.length >= 6).map(value => ({ value, kind: 'SETTING' }));
  } catch (_) { return []; }
}

// ── the swap lists ──────────────────────────────────────────────────────────
const lock = record => { const { enc_value, iv, tag } = encrypt(JSON.stringify(record), NAMESPACE); return [enc_value, iv, tag]; };
const open = row => { try { return JSON.parse(decrypt(row.enc_value, row.iv, row.tag, NAMESPACE)); } catch (_) { throw refuse(500, 'cannot_open', 'That list could not be opened. Start again with the original.'); } };

/** Gone means gone: called on every use of the page and by a timer. An expired row is also never read, whether or not it has been removed. */
async function purge(db) { const { rowCount } = await db.query(`DELETE FROM hide_names_jobs WHERE expires_at <= now()`); return rowCount || 0; }
async function load(db, staffId, id, forUpdate) {
  if (!UUID.test(String(id || ''))) throw refuse(404, 'not_found', 'That list is not here. It may have been deleted.');
  const { rows } = await db.query(`SELECT * FROM hide_names_jobs WHERE id = $1 AND staff_id = $2 AND expires_at > now()${forUpdate ? ' FOR UPDATE' : ''}`, [id, staffId]);
  if (!rows[0]) throw refuse(404, 'not_found', 'That list is not here. It may have been deleted.');
  return rows[0];
}
async function live(db, staffId, limit = MAX_LIVE) { return (await db.query(`SELECT * FROM hide_names_jobs WHERE staff_id = $1 AND expires_at > now() ORDER BY created_at DESC LIMIT $2`, [staffId, limit])).rows; }
async function list(db, staffId) {
  await purge(db);
  return (await db.query(`SELECT id, names_count, details_count, created_at, expires_at FROM hide_names_jobs WHERE staff_id = $1 AND expires_at > now() ORDER BY created_at DESC`, [staffId])).rows;
}
/** One, or all of this person's when no id is given. */
async function remove(db, staffId, id) {
  if (id === undefined) return (await db.query(`DELETE FROM hide_names_jobs WHERE staff_id = $1`, [staffId])).rowCount;
  await load(db, staffId, id); return (await db.query(`DELETE FROM hide_names_jobs WHERE id = $1 AND staff_id = $2`, [id, staffId])).rowCount;
}

async function inTurn(db, fn) {
  const c = await db.connect();
  try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

function checkText(text) {
  if (typeof text !== 'string' || !text.trim()) throw refuse(400, 'empty', 'Paste some writing in first.');
  if (text.length > MAX_CHARS) throw refuse(413, 'too_long', `That is ${text.length.toLocaleString('en-GB')} characters. This page takes ${MAX_CHARS.toLocaleString('en-GB')} at a time, so do it in parts.`);
  return text;
}
const fakesOf = rec => rec.entries.filter(e => e.type === 'name' && !e.phrase).map(e => e.fake);

/** What the page shows. `parts` holds real words, for the person who pasted them: never logged, never stored. */
function view(out, row, text) {
  const names = new Set(), details = new Set(); let places = 0;
  for (const p of out.parts) if (p.kind) { places++; (p.kind === 'NAME' ? names : details).add(p.kind === 'NAME' ? P.keyOf(p.real) : p.out); }
  return { id: row.id, rev: row.rev, created_at: row.created_at, expires_at: row.expires_at, text: out.text, places, names: names.size, details: details.size,
    parts: out.parts.map(p => (p.kind ? { r: p.real, o: p.out, k: p.kind === 'NAME' ? 'name' : p.kind === 'HIDDEN' ? 'hidden' : 'detail', w: p.why } : { r: p.out })),
    unsure: out.unsure.slice(0, 80), unsure_more: Math.max(0, out.unsure.length - 80), kinds: kinds(text) };
}

/**
 * The first check: list, patterns and rules. No id = a new swap list; with an id = the same swaps carried on (a word hidden or kept, or a
 * follow-up in the same conversation). change = { hide: 'words' } or { keep: 'words' }.
 */
async function hide(db, staffId, { text, id, change }) {
  checkText(text); await purge(db);
  const [people, extra] = await Promise.all([peopleFor(db), settingWords(db)]);
  return inTurn(db, async c => {
    let row, record, avoid = [];
    if (id) { row = await load(c, staffId, id, true); record = open(row); }
    else {
      const others = await live(c, staffId);
      if (others.length >= MAX_LIVE) throw refuse(409, 'too_many', `You have ${others.length} lists already. Delete some first.`);
      for (const o of others.slice(0, 3)) { try { avoid.push(...fakesOf(open(o))); } catch (_) { /* one that will not open is no reason to stop */ } }
    }
    const s = P.createSession({ people, extra, record, avoid });
    if (change && change.hide) s.hide(String(change.hide).slice(0, 300)); if (change && change.keep) s.leave(String(change.keep).slice(0, 300));
    const out = s.swap(text);
    return save(c, staffId, row, s, out, text);
  });
}
async function save(c, staffId, row, s, out, text) {
  const v = view(out, { id: null }, text), box = lock(s.record());
  const { rows } = row
    ? await c.query(`UPDATE hide_names_jobs SET enc_value=$3, iv=$4, tag=$5, names_count=$6, details_count=$7, rev=rev+1 WHERE id=$1 AND staff_id=$2 RETURNING id, rev, created_at, expires_at`, [row.id, staffId, ...box, v.names, v.details])
    : await c.query(`INSERT INTO hide_names_jobs (id, staff_id, enc_value, iv, tag, names_count, details_count, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(hours => $8)) RETURNING id, rev, created_at, expires_at`, [crypto.randomUUID(), staffId, ...box, v.names, v.details, KEEP_HOURS]);
  return Object.assign(v, rows[0]);
}

/**
 * The second check: our own model reads the safe version and says which names are left. Slow, so it runs apart from the first and never holds
 * the list while it thinks: whatever the person clicked in the meantime is read again before the names it found are added.
 */
const checking = new Set();
async function check(db, staffId, { text, id }) {
  checkText(text); const row = await load(db, staffId, id);
  if (checking.has(staffId)) throw refuse(429, 'busy', 'The second check is still reading. Give it a moment.');
  checking.add(staffId);
  try {
    const [people, extra] = await Promise.all([peopleFor(db), settingWords(db)]);
    const s = P.createSession({ people, extra, record: open(row) }), first = s.swap(text);
    const found = await P.findUnknownNames(first.text, { ignore: s.record().entries.filter(e => e.type === 'name').flatMap(e => e.fake.split(/[\s-]+/)), timeoutMs: 60000 });
    const state = { ran: !found.error, part: !!found.error && found.done > 0, reason: found.error || null, added: 0, seconds: Math.round(found.ms / 1000) };
    return await inTurn(db, async c => {
      const now = await load(c, staffId, id, true), s2 = P.createSession({ people, extra, record: open(now) });
      state.added = found.names.length ? s2.addNames(found.names, 'unlisted', 'found by the second check') : 0;
      const out = s2.swap(text);
      for (const d of found.details) if (out.text.includes(d) && !out.unsure.some(u => u.text === d)) out.unsure.push({ text: d, hidden: false, why: 'this detail could still point to somebody' });
      return Object.assign(await save(c, staffId, now, s2, out, text), { second: state });
    });
  } finally { checking.delete(staffId); }
}

/** The answer back in: which of this person's lists fits it is worked out from the made-up names in it, so the wrong list is never used unasked. */
async function restore(db, staffId, { text, id }) {
  checkText(text); await purge(db);
  const rows = await live(db, staffId); if (!rows.length) throw refuse(404, 'none', 'There is no list to put the names back from. They are deleted after three days.');
  const tried = rows.map(row => { let s; try { s = P.createSession({ record: open(row), cues: false }); } catch (_) { return null; } const out = s.restoreParts(text); return { row, out, score: out.names * 100 + out.found }; }).filter(Boolean);
  const best = tried.reduce((a, b) => (b.score > a.score ? b : a), tried[0]), level = tried.filter(t => t.score === best.score);
  let use = best;
  if (id) { use = tried.find(t => t.row.id === id); if (!use) throw refuse(404, 'not_found', 'That list is not here. It may have been deleted.'); }
  else if (best.score > 0 && level.length > 1) return { choose: level.map(t => ({ id: t.row.id, created_at: t.row.created_at, names: t.row.names_count, details: t.row.details_count })) };
  if (use.out.found === 0) return { id: use.row.id, back: 0, text, parts: [{ r: text }], check: use.out.check, nothing: true };
  return { id: use.row.id, created_at: use.row.created_at, back: use.out.back, text: use.out.text, check: use.out.check.slice(0, 40), better: best.row.id !== use.row.id && best.score > use.score ? { id: best.row.id, created_at: best.row.created_at } : null,
    parts: use.out.parts.map(p => (p.kind ? { r: p.out, b: p.real } : { r: p.real })) };
}

// ── what must not go to an outside service, names or no names ───────────────
const KINDS = [
  { kind: 'safeguarding', label: 'a safeguarding record', strong: /\bsafeguarding\b|\bchild protection\b|\bdisclos(?:ed|ure)\b|\bsection 47\b|\bsection 17\b|\bchild in need\b|\bMASH\b|\bLADO\b|\bstrategy meeting\b|\bnon.?accidental\b|\bsocial (?:worker|services)\b|\bdomestic (?:abuse|violence)\b|\bneglect(?:ed)?\b|\bsexual(?:ly|ised)?\b|\babus(?:e|ed|ive)\b|\bpolice protection\b|\bFGM\b|\bgrooming\b/gi,
    weak: /\bbruis(?:e|es|ing)\b|\bworried about\b|\bcause for concern\b|\bconcerns?\b|\bcourt order\b|\bpolice\b|\bhungry\b|\bunkempt\b|\bflinch(?:ed|es)?\b|\bfrightened\b|\bscared of\b|\bbody map\b|\bDSL\b|\bhit (?:me|him|her)\b|\bmarks? on (?:his|her|their)\b|\bearly help\b|\bdrunk\b|\bdrugs?\b/gi },
  { kind: 'sen', label: 'a special educational needs record', strong: /\bSEND?\b|\bSENCO\b|\bEHCP?\b|\b[Ee]ducation,? [Hh]ealth and [Cc]are [Pp]lan\b|\b[Ss]pecial [Ee]ducational [Nn]eeds\b|\b[Aa]utis(?:m|tic)\b|\bASD\b|\bADHD\b|\bIEP\b|\b[Pp]aediatrician\b|\b[Ss]peech and [Ll]anguage (?:[Tt]herapy|[Tt]herapist)\b|\bSALT\b|\b[Cc]erebral palsy\b|\b[Dd]own['’]?s [Ss]yndrome\b|\b[Dd]evelopmental delay\b|\b[Pp]ortage\b/g,
    weak: /\bnon.?verbal\b|\bsensory\b|\bone.to.one support\b|\b1:1\b|\bspeech delay\b|\beducational psychologist\b|\bmeltdowns?\b|\bstimming\b|\boccupational therap(?:y|ist)\b|\btargets?\b|\bdelay(?:ed)?\b/gi },
  { kind: 'medical', label: 'a medical record', strong: /\bdiagnos(?:is|ed)\b|\bmedication\b|\bprescri(?:bed|ption)\b|\bepi.?pens?\b|\banaphyla(?:xis|ctic)\b|\bepilep(?:sy|tic)\b|\bseizures?\b|\bdiabet(?:es|ic)\b|\bcare plan\b|\bhospital\b|\bNHS (?:no|number)\b|\ballergy clinic\b|\boncolog\w*|\bpregnan(?:t|cy)\b|\bmental health\b|\bdepression\b/gi,
    weak: /\binhaler\b|\basthma\b|\ballerg(?:y|ic|ies)\b|\btemperature\b|\bcalpol\b|\bnurofen\b|\beczema\b|\bGP\b|\bdoctors?\b|\bvomit(?:ed|ing)?\b|\bantibiotics?\b|\bdos(?:e|age)\b|\brash\b|\b\d+(?:\.\d+)?\s?ml\b/gi },
  { kind: 'hr', label: 'a staff record', strong: /\bdisciplinary\b|\bgrievance\b|\b(?:written|verbal|final) warning\b|\bdismiss(?:al|ed)\b|\bsickness absence\b|\bfit note\b|\bsick note\b|\breturn to work (?:interview|meeting)\b|\bcapability (?:meeting|procedure|process)\b|\bsettlement agreement\b|\bredundanc(?:y|ies)\b|\bmaternity (?:leave|pay)\b|\bprobation(?:ary)? (?:review|meeting|period|extended)\b|\bpayslip\b|\bdbs (?:number|certificate|check)\b/gi,
    weak: /\bsupervision\b|\bappraisal\b|\bsalary\b|\bhourly rate\b|\bprobation\b|\boff sick\b|\blateness\b|\bresign(?:ed|ation)\b|\boccupational health\b|\bnational insurance\b|\bovertime\b|\bperformance\b|\bpayroll\b|\breferences?\b/gi },
];
/** One strong word, or two different weak ones. Returns the ordinary words it went by, so the person can see why. */
function kinds(text) {
  const t = String(text).slice(0, MAX_CHARS), pick = re => [...new Set((t.match(re) || []).map(x => x.toLowerCase()))];
  return KINDS.map(k => { const s = pick(k.strong), w = pick(k.weak); return s.length || w.length >= 2 ? { kind: k.kind, label: k.label, words: s.concat(w).slice(0, 4) } : null; }).filter(Boolean);
}

// ── a dropped file ──────────────────────────────────────────────────────────
let reading = 0;
function readDocument(buf, name) {
  if (reading >= 2) return Promise.reject(refuse(429, 'busy', 'Two files are being read already. Try again in a moment.'));
  const { Worker } = require('worker_threads'); reading++;
  return new Promise((resolve, reject) => {
    const no = () => reject(refuse(422, 'unreadable', 'That file could not be read. Paste the words in instead.'));
    let w; try { w = new Worker(path.join(__dirname, 'read-document-worker.js'), { workerData: { buf, name: String(name || '').slice(-80), max: MAX_CHARS }, resourceLimits: { maxOldGenerationSizeMb: 256 }, stdout: true, stderr: true }); } catch (_) { return no(); }
    w.stdout.resume(); w.stderr.resume();                     // a reader's own warnings can quote the document: never into the server's log
    const t = setTimeout(() => { w.terminate(); reject(refuse(422, 'too_slow', 'That file took too long to read, so it was stopped. Paste the words in instead.')); }, 25000);
    w.once('message', m => { clearTimeout(t); w.terminate(); if (m.ok) resolve({ text: m.text, cut: m.cut }); else reject(refuse(m.status, 'unreadable', m.message)); });
    w.once('error', () => { clearTimeout(t); no(); }); w.once('exit', () => { clearTimeout(t); no(); });
  }).finally(() => { reading--; });
}

module.exports = { MAX_CHARS, MAX_FILE, KEEP_HOURS, hide, check, restore, list, remove, purge, kinds, readDocument, peopleFor, settingWords };
