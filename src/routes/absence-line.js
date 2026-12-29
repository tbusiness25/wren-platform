'use strict';
/* ═══════════════════════════════════════════════════════════════════════════════════════════════
   b751 (15 Dec 2026) — /api/absence-line : James as the staff absence line.

   Staff ring in instead of texting the deputy. James (the LOCAL Dograh James on the Ascent, never Vapi)
   identifies the caller, records the absence as a category (unwell / family / something else) and never a
   diagnosis, asks Wren for a cover plan, and tells the absence lead. The lead approves the plan, changes it
   or says "I'll sort it" in the app; Wren then carries it out: rota changes are PROPOSED rows the lead
   confirms one by one, colleague messages are prepared (held on dev, never sent), and an agency gets an
   email draft and a phone script for James (the call itself is a later phase: the hook is here, not the call).

   TWO DOORS
     /james/*   James's four tools. Above authenticate; the only proof is Dograh's x-dograh-secret, checked by
                src/lib/dograh-secret.js, which FAILS CLOSED on any database that is not a *_dev one unless
                DOGRAH_TOOLS_LIVE=true is set on purpose. Vapi's secret is NOT accepted here: absence reasons
                can be health data, and the cloud James must not carry them. Reached through the b672 tool gate
                (your-server:3016 -> wren-ladn-dev only). Named exactly in server-unified.js's two gates.
                James is told nothing about the caller: every `say` is an instruction. A failed identity check
                and an unknown caller get the same answer.
     the rest   Roost: absence leads (settings.absence_line.lead_ids) and managers only. Reason category and
                note are shown only here.

   Health data rule: a category (sick|family|other) plus an optional short note (140 chars) on
   absence_cover_plans. A notification, a task, an action, a log line carry ids, dates, times and rooms only.
   ═══════════════════════════════════════════════════════════════════════════════════════════════ */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { dograhSecretOk } = require('../lib/dograh-secret');
const COVER = require('../lib/absence-cover');
const SL = require('../lib/sickness-line');   // identify() and the name match: one copy of how a caller is recognised
const LEADS = require('../lib/absence-leads'); // b770: leads by weekday, quiet hours, the Staff cover module switch
const ACODE = require('../lib/absence-code'); // b774: the personal absence-line code and the call token
const { hasCapability } = require('../lib/capabilities'); // b774: staff_cover_lead (Nest)
const bcrypt = require('bcryptjs');

/* ── b770 (18 Dec 2026) — STAFF COVER: this file is now the module's one record path ───────────────────────
   Three ways in, one record (recordAbsence), one plan (makePlan), the same leads (tellLead):
     james   the phone line (/james/*), an extra: the module works without it
     seed    "Report that I'm off" in the HR app (POST /mine): the person reports for themselves
     roost   "Record an absence" on Absences today (POST /record): a lead who took a call or a text
   New in b770: children who are off no longer count (src/lib/offratio.js); when no room goes under ratio Wren
   closes the absence itself and the lead gets an FYI (absence_line.auto_when_no_cover, default on); leads by
   weekday, skipping a lead who is off, with quiet hours (src/lib/absence-leads.js); an "unwell" report also
   makes the b667 sickness record against the SAME absence (one staff line, not two); the whole thing sits
   behind the feature flag `staff_cover`. */
const CHANNELS = ['james', 'roost', 'seed'];

const REASONS = ['sick', 'family', 'other'];
const PARTS = ['all', 'am', 'pm'];
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];
const isDev = () => /_dev$/i.test(String(process.env.PG_DB || process.env.PG_DATABASE || ''));
const londonToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const clip = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);
const intOf = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

async function getSettings(db) {
  const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'absence_line'`);
  let v = {};
  try { v = rows[0] ? (typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value) : {}; } catch (_) { v = {}; }
  return {
    enabled: v.enabled !== false,
    lead_ids: Array.isArray(v.lead_ids) ? v.lead_ids.map(Number).filter(Boolean) : [],
    reach: Array.isArray(v.reach) && v.reach.length ? v.reach : ['app', 'phone'],
    escalate_after_min: Number(v.escalate_after_min) > 0 ? Number(v.escalate_after_min) : 15,
    send_to_staff: v.send_to_staff === true,          // prod only, and only once the owner turns it on
    agency_calls_by_james: v.agency_calls_by_james === true,   // later phase; the hook refuses until built
    // b770
    auto_when_no_cover: v.auto_when_no_cover !== false,        // no room under ratio -> Wren closes it, the lead gets an FYI
    lead_rules: LEADS.cleanRules(v.lead_rules),                // { mon: [id | 'senior_on_rota', ...], ... } or null (= lead_ids every day)
    quiet: LEADS.cleanQuiet(v.quiet),                          // leads' quiet hours, default 21:00 to 06:15
    staff_phone: clip(v.staff_phone, 40) || '',                // the number staff ring; empty = "Phone line: not connected"
    vapi_enabled: v.vapi_enabled === true,
    ...ACODE.codeSettings(v),
  };
}
/** What is stored: every key, so saving one part of the page never drops another. */
function settingsToStore(st) {
  return { enabled: st.enabled, lead_ids: st.lead_ids, reach: st.reach, escalate_after_min: st.escalate_after_min,
    send_to_staff: st.send_to_staff, agency_calls_by_james: st.agency_calls_by_james,
    auto_when_no_cover: st.auto_when_no_cover, lead_rules: st.lead_rules || {}, quiet: st.quiet, staff_phone: st.staff_phone,
    vapi_enabled: st.vapi_enabled === true, code_length: st.code_length, max_wrong_per_call: st.max_wrong_per_call, max_wrong_per_day: st.max_wrong_per_day, james_phrase: st.james_phrase };
}
const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const ymdOf = d => (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10) : String(d).slice(0, 10));
// The lead opens Roost from the notification. A phone that only has Seed installed needs the whole address.
// b774: the lead opens Nest. A phone that only has Seed installed needs the whole address (WREN_NEST_URL, e.g. https://ey.example-nursery.co.uk).
const nestLink = path => { const base = String(process.env.WREN_NEST_URL || process.env.EY_BASE_URL || '').trim().replace(/\/+$/, ''); return base ? base + path : path; };
const roostLink = path => { const base = String(process.env.WREN_ROOST_URL || process.env.ADMIN_BASE_URL || '').trim().replace(/\/+$/, ''); return base ? base + path : path; };

// ── the caller reference James carries between tools ─────────────────────────────────────────────
// An opaque, signed, short-lived string. James never sees a name or an id he could read back.
function refKey() { return crypto.createHash('sha256').update('b751:' + String(process.env.DOGRAH_WEBHOOK_SECRET || process.env.JWT_SECRET || 'dev')).digest(); }
function makeRef(staffId, confirmed) {
  const body = Buffer.from(JSON.stringify({ s: staffId, c: confirmed ? 1 : 0, e: Date.now() + 30 * 60000 })).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', refKey()).update(body).digest('base64url').slice(0, 22);
}
function readRef(ref) {
  const [body, sig] = String(ref || '').split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', refKey()).update(body).digest('base64url').slice(0, 22);
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString()); return o.e > Date.now() ? o : null; } catch (_) { return null; }
}

// Dograh posts the tool's parameters as the body; Vapi-style envelopes are unwrapped the same way vapi-actions does.
function argsOf(body) {
  const b = body || {};
  const tc = b.message && b.message.toolCalls && b.message.toolCalls[0];
  if (tc && tc.function) { try { return typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments; } catch (_) { return {}; } }
  return b;
}
const say = (res, text, extra) => res.json(Object.assign({ result: text }, extra || {}));
const NOT_MATCHED = 'Say: "I can\'t match you to our staff list from here, so I\'ll ask a manager to ring you back." Take their name and best number as an ordinary message with notify_manager. Do not record an absence.';

// ════════════════════════════════════ JAMES'S TOOLS ═════════════════════════════════════════════
const james = express.Router();
james.use(express.json({ limit: '64kb' }));
const viaVapi = req => /\/vapi$/.test(req.baseUrl || '');
function vapiSecretOk(req) {
  const s = process.env.VAPI_WEBHOOK_SECRET;
  if (!s) return isDev();
  const got = Buffer.from(String(req.headers['x-vapi-secret'] || '')), want = Buffer.from(s);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
james.use((req, res, next) => {
  const vapi = viaVapi(req);
  if (vapi ? !vapiSecretOk(req) : !dograhSecretOk(req)) return res.status(401).json({ error: 'unauthorised' });
  res.set('Cache-Control', 'no-store');
  if (vapi) {
    // Vapi reads results[0].result for a function tool (as vapi-actions does)
    const tc = req.body && req.body.message && req.body.message.toolCalls && req.body.message.toolCalls[0];
    const toolCallId = tc ? (tc.id || tc.toolCallId) : null;
    const send = res.json.bind(res);
    res.json = body => (body && typeof body.result === 'string' ? send(Object.assign({ results: [{ toolCallId, result: body.result }] }, body)) : send(body));
  }
  // b770: the module switch. Off = James takes an ordinary message instead.
  (async () => {
    const db = getPool();
    if (vapi && !(await getSettings(db)).vapi_enabled) return res.status(403).json({ error: 'The phone absence line is not switched on here.' });
    if (!(await LEADS.moduleOn(db))) return res.json({ result: 'The staff absence line is switched off. Take their name and number as a message for the manager with notify_manager.', matched: false, recorded: false });
    next();
  })().catch(() => next());
});

// b774 — the call id: Vapi's own (message.call.id) wins over anything the model typed; Dograh passes it as an argument.
const callIdOf = (body, a) => String((body && body.message && body.message.call && body.message.call.id) || (a && (a.call_id || a.callId)) || '').slice(0, 80);
const NEED_VERIFY = 'You cannot record anything until the caller has been checked. Say: "I just need to check who I\'m speaking to first." Ask for their full name and their personal absence-line code, then call verify_caller.';
/** The staff member a valid call token stands for, or null after answering the refusal. */
function tokenWho(req, res, a, extra) {
  const tok = ACODE.readToken(a.call_token, callIdOf(req.body, a));
  if (!tok) { say(res, NEED_VERIFY, Object.assign({ recorded: false, verified: false }, extra || {})); return null; }
  return tok;
}
/** The absence must be this caller's own: a token for one person never writes to another's absence. */
async function ownsPlan(db, planId, staffId) {
  const { rows } = await db.query(`SELECT 1 FROM absence_cover_plans WHERE id = $1 AND staff_id = $2`, [planId, staffId]);
  return rows.length > 0;
}
/** One lead, told once, about the caller's own code (first name only, never a reason). */
async function fyiAboutCode(db, st, staff, title, body) {
  const day = londonToday();
  let leads = (await LEADS.leadsFor(db, st, { day: LEADS.ruleDay(day, day), absent: staff.id, skip: [] })).ids;
  if (!leads.length) {
    const { rows: m } = await db.query(`SELECT id FROM staff WHERE is_active AND role = ANY($1::text[]) AND id <> $2 ORDER BY (role='manager') DESC, id LIMIT 1`, [MANAGER_ROLES, staff.id]);
    leads = m.map(r => r.id);
  }
  if (!leads[0]) return null;
  try {
    return await require('../services/notification-dispatcher').notifyAsync('staff_cover_fyi', 'staff', leads[0], title, body,
      { priority: 'normal', relatedTable: 'staff_phone_codes', relatedId: staff.id, link: roostLink('/absence-settings.html') });
  } catch (e) { console.error('[absence-line] code FYI failed:', e.message); return null; }
}

/* verify_caller(name_said, code, call_id, caller_number?)  — b774
   The only way to a call token. A wrong name and a wrong code get the same words. */
james.post('/verify-caller', async (req, res) => {
  try {
    const a = argsOf(req.body);
    const db = getPool();
    const st = await getSettings(db);
    if (!st.enabled) return say(res, 'The absence line is switched off. Take a message for the manager with notify_manager.', { ok: false });
    const callId = callIdOf(req.body, a);
    const cust = req.body && req.body.message && req.body.message.call && req.body.message.call.customer;
    const r = await ACODE.verifyCaller(db, { name_said: a.name_said || a.name, code: a.code, call_id: callId, caller_number: a.caller_number || a.from || (cust && cust.number) }, st);
    const first = r.staff ? (r.staff.preferred_name || r.staff.first_name) : null;
    if (r.status === 'ok') {
      return say(res, `Verified. Say: "Thank you, ${first}." Then ask which day or days they will be off and whether it is the whole day, the morning or the afternoon. Then ask: "Are you OK to say roughly why: unwell, family, or something else?" Nothing more about the reason. Then call record_absence with this call_token.`,
        { ok: true, staff_first_name: first, call_token: r.token });
    }
    if (r.status === 'bad_call') return say(res, 'The system could not tell which call this is. Take their name and number as a message with notify_manager.', { ok: false });
    if (r.status === 'no_code') {
      await fyiAboutCode(db, st, r.staff, `${first} rang the absence line but has not set a code`, `${first} has no absence-line code yet, so Wren did not record an absence. Please ring ${first} back. They can set a code in Nest, More, My absence line code.`);
      return say(res, 'Say: "I can\'t take absences by phone for you yet, because you haven\'t set your absence-line code. In Nest, open More, then My absence line code. I\'ve let the person who sorts absences know you rang, and they\'ll call you back." Take any message with notify_manager. Do not record an absence.', { ok: false, reason: 'no_code' });
    }
    if (r.status === 'locked') {
      if (r.locked_now) await fyiAboutCode(db, st, r.staff, `The absence line is locked for ${first}`, `Someone gave the wrong absence code for ${first} ${st.max_wrong_per_day} times today. It stays locked until a manager resets it in Staff cover settings.`);
      return say(res, 'Say: "That code has been locked, so I can\'t take an absence on this call. A manager will sort it out." Take their name and number as a message with notify_manager. Do not record an absence.', { ok: false, reason: 'locked' });
    }
    if (r.status === 'stopped') {
      return say(res, 'Say: "I\'m sorry, I can\'t check that here. Let me take a message for a manager." Take their name and number with notify_manager. Do not ask for the code again and do not record an absence.', { ok: false, reason: 'stopped' });
    }
    return say(res, 'Say: "I\'m sorry, I can\'t match that name and code. Shall we try once more?" Ask again for their full name and their code. Never say which of the two was wrong.', { ok: false, reason: 'wrong' });
  } catch (e) {
    console.error('[absence-line] verify-caller:', e.message);
    return say(res, 'The office system did not answer. Take their name and number as a message with notify_manager and say a manager will ring back.', { ok: false });
  }
});

/* identify_caller(number, name?, date_of_birth?)
   1st call: the number. One staff phone matches -> "ask them to confirm their name", with a ref.
   2nd call: ref + the name they gave. It must loosely match that person, or it is a miss.
   No number match: ask name and date of birth, then SL.identify (name + DOB, or name + payroll last 3). */
james.post('/identify', async (req, res) => {
  // b774: the name-and-date-of-birth route is retired. A caller is checked by their personal code (verify_caller).
  return say(res, 'That check is no longer used. Ask for their full name and their personal absence-line code, then call verify_caller.', { matched: false });
  /* eslint-disable no-unreachable */
  try {
    const a = argsOf(req.body);
    const db = getPool();
    const st = await getSettings(db);
    if (!st.enabled) return say(res, 'The absence line is switched off. Take a message for the manager with notify_manager.', { matched: false });
    const prior = readRef(a.caller_ref);
    if (prior && !prior.c) {
      if (!clip(a.name, 80)) return say(res, 'Ask: "Can I just check who I\'m speaking to?" Then call identify_caller again with caller_ref and their name.', { matched: false, caller_ref: a.caller_ref });
      const { rows } = await db.query(`SELECT id, first_name, preferred_name, last_name FROM staff WHERE id = $1 AND is_active`, [prior.s]);
      if (rows[0] && SL.nameLooselyMatches(a.name, rows[0])) {
        return say(res, 'Confirmed. Ask: which day or days they will be off, the whole day or part of it, and when they expect to be back. Then ask: "Are you OK to say roughly why: unwell, family, or something else?" Nothing more about the reason. Then call record_absence with this call_token.',
          { matched: true, caller_ref: makeRef(prior.s, true) });
      }
      return say(res, NOT_MATCHED, { matched: false });
    }
    const number = a.number || a.from || a.caller_number;
    const today = londonToday();
    const CONFIRMED = 'Confirmed. Ask: which day or days they will be off, the whole day or part of it, and when they expect to be back. Then ask: "Are you OK to say roughly why: unwell, family, or something else?" Nothing more about the reason. Then call record_absence with this call_token.';
    const byPhone = await SL.identify(db, { from: number }, today);
    if (byPhone.staff_id) {
      // the number is a staff phone: the name they give must be that person's
      if (!clip(a.name, 80)) {
        return say(res, 'Ask the caller to confirm their full name ("Can I just check who I\'m speaking to?"), then call identify_caller again with caller_ref and the name they give. Do not say any name yourself.',
          { matched: 'pending', caller_ref: makeRef(byPhone.staff_id, false) });
      }
      const { rows } = await db.query(`SELECT id, first_name, preferred_name, last_name FROM staff WHERE id = $1`, [byPhone.staff_id]);
      if (rows[0] && SL.nameLooselyMatches(a.name, rows[0])) return say(res, CONFIRMED, { matched: true, caller_ref: makeRef(byPhone.staff_id, true) });
      // a different name on a staff phone: fall through to the date-of-birth check
    }
    if (!clip(a.name, 80) || !clip(a.date_of_birth, 40)) {
      return say(res, 'Ask for their full name and their date of birth, then call identify_caller again with name and date_of_birth.', { matched: false });
    }
    const hit = await SL.identify(db, { from: null, name: a.name, date_of_birth: a.date_of_birth, payroll_last3: a.payroll_last3 }, today);
    if (!hit.staff_id) return say(res, NOT_MATCHED, { matched: false });
    return say(res, CONFIRMED, { matched: true, caller_ref: makeRef(hit.staff_id, true) });
  } catch (e) {
    console.error('[absence-line] identify:', e.message);
    return say(res, 'The office system did not answer. Take their name and number as a message with notify_manager and say a manager will ring back.');
  }
});

/* record_absence(caller_ref, date_from, date_to, part_day, reason_category, expected_return, note) */
james.post('/record', async (req, res) => {
  try {
    const a = argsOf(req.body);
    const who = tokenWho(req, res, a);   // b774: a valid call token for THIS call, or nothing is written
    if (!who) return;
    const today = londonToday();
    const from = YMD.test(a.date_from || '') ? a.date_from : (SL.parseDate(a.date_from, today) || today);
    const to = YMD.test(a.date_to || '') ? a.date_to : (SL.parseDate(a.date_to, today) || from);
    if (to < from) return say(res, 'The last day is before the first. Ask them again which days, then call record_absence again.', { recorded: false });
    // b770: already reported for those days (in Seed, or an earlier call)? One record, not two.
    const { rows: dup } = await getPool().query(
      `SELECT id FROM absence_cover_plans WHERE staff_id = $1 AND status <> 'cancelled' AND date_from <= $3::date AND date_to >= $2::date ORDER BY id DESC LIMIT 1`, [who.s, from, to]);
    if (dup.length) return say(res, 'This absence is already recorded. Say: "That\'s already recorded, thank you. You don\'t need to do anything else." Then ask if there is anything else, and end the call politely. Do not call cover_plan or tell_absence_lead.',
      { recorded: true, already: true, absence_id: dup[0].id });
    const out = await recordAbsence(getPool(), {
      staff_id: who.s, date_from: from, date_to: to, part_day: a.part_day, reason_category: a.reason_category,
      expected_return: a.expected_return, note: a.note, channel: 'james', call_id: callIdOf(req.body, a), caller_number: a.from,
      identified_by: 'code',
    });
    if (out.already) return say(res, 'This absence is already recorded. Say: "That\'s already recorded, thank you. You don\'t need to do anything else." Then ask if there is anything else, and end the call politely. Do not call cover_plan or tell_absence_lead.',
      { recorded: true, already: true, absence_id: out.plan_id });
    // b770 — one staff line: only for "unwell" does James go on to the sickness line's questions (b667), and
    // their answers go on the sickness record of THIS absence through sick_details. A workflow that has no
    // sick_details tool (b751's workflow 6) simply goes straight to cover_plan, as before.
    const sickNext = out.sickness_report_id
      ? ' If you have the sick_details tool: ask when they expect to be back, whether it is sickness or diarrhoea (if yes, say they must be clear for 48 hours before coming back), and whether it was caused by something at work; then call sick_details with the same call_token and this absence_id. Ask nothing else about their health.'
      : '';
    return say(res, 'Recorded. Say: "Thank you, that\'s recorded. I hope things get better."' + sickNext + ' Then call cover_plan with this absence_id and the same call_token. Do not read any of it back.',
      { recorded: true, absence_id: out.plan_id, sick: !!out.sickness_report_id });
  } catch (e) {
    console.error('[absence-line] record:', e.message);
    return say(res, 'The office system did not answer. Tell them you have noted it and a manager will ring them back; take a message with notify_manager.', { recorded: false });
  }
});

/* sick_details(absence_id, expected_back, sickness_or_diarrhoea, work_related, seen_doctor)   — b770
   The b667 sickness questions, asked only when the reason was "unwell". Yes/no answers and a date: no free
   text about health is taken here. They land on the sickness record made with the absence. */
james.post('/sick-details', async (req, res) => {
  try {
    const a = argsOf(req.body);
    const who = tokenWho(req, res, a);
    if (!who) return;
    const id = intOf(a.absence_id);
    if (!id) return say(res, 'No absence_id. Call record_absence first.');
    if (!(await ownsPlan(getPool(), id, who.s))) return say(res, NEED_VERIFY, { recorded: false, verified: false });
    await sickDetails(getPool(), id, a);
    return say(res, 'Noted. Do not read any of it back. Now call cover_plan with this absence_id.', { absence_id: id });
  } catch (e) {
    console.error('[absence-line] sick-details:', e.message);
    return say(res, 'Carry on: call cover_plan with this absence_id.');
  }
});

/* cover_plan(absence_id) */
james.post('/cover-plan', async (req, res) => {
  try {
    const a = argsOf(req.body);
    const who = tokenWho(req, res, a);
    if (!who) return;
    const id = intOf(a.absence_id);
    if (!id) return say(res, 'No absence_id. Call record_absence first.');
    if (!(await ownsPlan(getPool(), id, who.s))) return say(res, NEED_VERIFY, { recorded: false, verified: false });
    const p = await makePlan(getPool(), id);
    return say(res, (p.needs_cover
      ? 'Cover is needed and Wren has a plan. Say: "We\'ll sort cover, you don\'t need to do anything." '
      : 'No cover is needed. Say: "We\'re fine for staff, don\'t worry." ')
      + 'Then call tell_absence_lead with this absence_id. Do not read out names or the plan.',
    { absence_id: id, needs_cover: p.needs_cover });
  } catch (e) {
    console.error('[absence-line] cover-plan:', e.message);
    return say(res, 'Wren could not work out cover. Call tell_absence_lead anyway; the lead will sort it.');
  }
});

/* tell_absence_lead(absence_id) */
james.post('/tell-lead', async (req, res) => {
  try {
    const a = argsOf(req.body);
    const who = tokenWho(req, res, a);
    if (!who) return;
    const id = intOf(a.absence_id);
    if (!id) return say(res, 'No absence_id.');
    if (!(await ownsPlan(getPool(), id, who.s))) return say(res, NEED_VERIFY, { recorded: false, verified: false });
    const r = await tellLead(getPool(), id);
    if (r.held_until) return say(res, 'It is recorded, and the person who sorts absences will see it first thing in the morning. Say: "That\'s recorded; the person who sorts absences will see it first thing in the morning." Then ask if there is anything else, and end the call politely.', { told: false, held: true });
    return say(res, r.lead_id
      ? 'The absence lead has it. Say: "I\'ve passed it to the person who sorts absences; they\'ll be in touch if they need you." Then ask if there is anything else, and end the call politely.'
      : 'Nobody is set up as absence lead. Say a manager will be in touch, and take a message with notify_manager.', { told: !!r.lead_id });
  } catch (e) {
    console.error('[absence-line] tell-lead:', e.message);
    return say(res, 'Say a manager will be in touch, and take a message with notify_manager.');
  }
});

router.use('/james', james);
router.use('/vapi', james);   // b774: the Vapi James, same tools, behind vapi_enabled

// ═════════════════════════════════════ THE WORK ════════════════════════════════════════════════
/** b782 — ONE record per person and dates, even on a double tap. The check and the inserts happen in one transaction
 *  behind a per-person advisory lock, so two requests at once cannot both pass the "already recorded?" test and make
 *  two absences, two plans and two sickness records. A call from inside a caller's own transaction (a client, not a
 *  pool) skips this and writes as before. Returns { already: true, plan_id } when the days were already recorded
 *  (unless p.even_if_recorded). */
async function recordAbsence(db, p) {
  if (typeof db.connect !== 'function') return recordAbsenceRaw(db, p);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(782, $1::int)', [Number(p.staff_id)]);
    if (!p.even_if_recorded) {
      const { rows: dup } = await client.query(
        `SELECT id FROM absence_cover_plans WHERE staff_id = $1 AND status <> 'cancelled' AND date_from <= $3::date AND date_to >= $2::date ORDER BY id DESC LIMIT 1`,
        [Number(p.staff_id), p.date_from, p.date_to || p.date_from]);
      if (dup.length) { await client.query('ROLLBACK'); return { already: true, plan_id: dup[0].id }; }
    }
    const out = await recordAbsenceRaw(client, p);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already gone */ }
    throw e;
  } finally { client.release(); }
}
async function recordAbsenceRaw(db, p) {
  const staffId = Number(p.staff_id);
  const part = PARTS.includes(p.part_day) ? p.part_day : 'all';
  const reason = REASONS.includes(p.reason_category) ? p.reason_category : 'other';
  const from = p.date_from, to = p.date_to || p.date_from;
  const ret = YMD.test(p.expected_return || '') ? p.expected_return : null;
  const chan = CHANNELS.includes(p.channel) ? p.channel : 'james';
  // Wren's operational absence table (the rota sync, Bradford and return-to-work read it). A sickness record
  // must be confirmed by a manager, as on the sickness line; family/other are pending too.
  const type = reason === 'sick' ? 'sick' : reason === 'family' ? 'family' : 'other';
  const days = (new Date(to + 'T12:00:00Z') - new Date(from + 'T12:00:00Z')) / 86400000 + 1;
  const { rows: ar } = await db.query(
    `INSERT INTO absence_requests (staff_id, start_date, end_date, request_type, absence_type, days_count, half_day, notes, status,
                                   auto_approved, created_via, reported_at, reported_channel, return_to_work_date)
     VALUES ($1, $2::date, $3::date, $4, $4, $5, $6, $7, 'pending', false, 'absence-line', now(), $8, $9::date) RETURNING id`,
    [staffId, from, to, type, part === 'all' ? days : days - 0.5, part === 'all' ? null : part,
      chan === 'seed' ? 'Reported by the member of staff in Seed (Staff cover).' : chan === 'roost' ? 'Recorded in Roost for them (Staff cover).' : 'Reported on the absence line (b751).', chan, ret]);
  const { rows } = await db.query(
    `INSERT INTO absence_cover_plans (absence_request_id, staff_id, date_from, date_to, part_day, reason_category, expected_return,
                                      note, channel, call_id, caller_number, identified_by)
     VALUES ($1,$2,$3::date,$4::date,$5,$6,$7::date,$8,$9,$10,$11,$12) RETURNING id`,
    [ar[0].id, staffId, from, to, part, reason, ret, clip(p.note, 140), chan,
      clip(p.call_id, 80), clip(p.caller_number, 30), clip(p.identified_by, 20)]);
  const planId = rows[0].id;
  // b770 — one staff line, not two. An "unwell" report also makes the sickness line's own record (b667's
  // sickness_reports) against the SAME absence_requests row, so return-to-work, the staff timeline and "Being
  // off sick" in Seed all see one absence. No health detail is written: dates only (the yes/no questions arrive
  // through sickDetails). summary_status 'none' keeps the sickness line's write-up job (a local-model call)
  // away from a record that has no call to write up. A schema without the sickness tables just skips this.
  let sicknessId = null;
  if (reason === 'sick') {
    let sp = false;
    try { await db.query('SAVEPOINT b782_sick'); sp = true; } catch (_) { sp = false; }   // inside the lock's transaction a failed insert must not abort the absence
    try {
      const { rows: sr } = await db.query(
        `INSERT INTO sickness_reports (staff_id, absence_request_id, channel, identified_by, status, reported_at, started_on, expected_back, summary_status)
         VALUES ($1, $2, $3, $4, 'reported', now(), $5::date, $6::date, 'none') RETURNING id`,
        [staffId, ar[0].id, chan === 'james' ? 'james-absence-line' : chan, clip(p.identified_by, 20), from, ret]);
      sicknessId = Number(sr[0].id);
      await db.query(`UPDATE absence_cover_plans SET sickness_report_id = $2 WHERE id = $1`, [planId, sicknessId]);
      if (sp) await db.query('RELEASE SAVEPOINT b782_sick');
    } catch (e) {
      if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT b782_sick'); } catch (_) { /* gone */ } }
      console.error('[absence-line] sickness record not made (the absence itself is recorded):', e.message);
    }
  }
  // Whole days off: their shifts are marked away on the rota (as the sickness line does), so every ratio view
  // stops counting them. Part days are left to the plan (the rota has no half-absent shift).
  if (part === 'all' || from !== to) {
    const { rows: marked } = await db.query(
      `UPDATE rota_shifts SET is_absent = true
        WHERE staff_id = $1 AND shift_date BETWEEN $2::date AND $3::date AND COALESCE(is_absent,false) = false
          AND ($4 = 'all' OR shift_date NOT IN ($2::date, $3::date))
        RETURNING id`, [staffId, from, to, part]);
    await db.query(`UPDATE absence_cover_plans SET rota_marked = $2::jsonb WHERE id = $1`, [planId, JSON.stringify(marked.map(r => r.id))]);
  }
  return { plan_id: planId, absence_request_id: ar[0].id, sickness_report_id: sicknessId };
}

/** b770 — the sickness line's yes/no questions for an "unwell" absence, onto its sickness record. */
async function sickDetails(db, planId, a) {
  const { rows } = await db.query(`SELECT sickness_report_id, absence_request_id, date_to::text AS date_to FROM absence_cover_plans WHERE id = $1`, [planId]);
  const row = rows[0];
  if (!row || !row.sickness_report_id) return { ok: false };
  const yn = v => (v === true || /^(y|yes|true)$/i.test(String(v || '')) ? true : (v === false || /^(n|no|false)$/i.test(String(v || '')) ? false : null));
  const today = londonToday();
  const back = YMD.test(a.expected_back || '') ? a.expected_back : (SL.parseDate(a.expected_back, today) || null);
  const dv = yn(a.sickness_or_diarrhoea != null ? a.sickness_or_diarrhoea : a.is_dv);
  await db.query(
    `UPDATE sickness_reports SET expected_back = COALESCE($2::date, expected_back), expected_back_words = COALESCE($3, expected_back_words),
            is_dv = COALESCE($4, is_dv), work_related = COALESCE($5, work_related), seen_doctor = COALESCE($6, seen_doctor), updated_at = now()
      WHERE id = $1`,
    [row.sickness_report_id, back, back ? null : clip(a.expected_back, 60), dv, yn(a.work_related), yn(a.seen_doctor)]);
  if (back) {
    await db.query(`UPDATE absence_cover_plans SET expected_return = $2::date, updated_at = now() WHERE id = $1`, [planId, back]);
    await db.query(`UPDATE absence_requests SET return_to_work_date = $2::date WHERE id = $1`, [row.absence_request_id, back]);
  }
  return { ok: true };
}

async function makePlan(db, planId) {
  const { rows } = await db.query(`SELECT * FROM absence_cover_plans WHERE id = $1`, [planId]);
  const row = rows[0];
  if (!row) throw Object.assign(new Error('not found'), { status: 404 });
  const ymd = d => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
  const p = await COVER.plan(db, { staff_id: row.staff_id, date_from: ymd(row.date_from), date_to: ymd(row.date_to),
    part_day: row.part_day, unmark: row.rota_marked || [] });
  const status = p.needs_cover ? 'planned' : 'no_cover_needed';
  await db.query(
    `UPDATE absence_cover_plans SET plan = $2::jsonb, plan_text = $3, needs_cover = $4, plan_made_at = now(), why_words = $6,
            status = CASE WHEN status IN ('recorded','planned','no_cover_needed') THEN $5 ELSE status END, updated_at = now()
      WHERE id = $1`, [planId, JSON.stringify(p), p.text, p.needs_cover, status, p.why_words || null]);
  return p;
}

/** b770 — "Sam is off today, no change for you" to the people working in the affected room. Prepared the same
 *  way as every other colleague message: held on dev, shown-not-sent on live until send_to_staff is on. */
async function roomMessages(db, planId, st) {
  const { rows } = await db.query(
    `SELECT p.staff_id, p.plan, COALESCE(s.preferred_name, s.first_name) AS name FROM absence_cover_plans p JOIN staff s ON s.id = p.staff_id WHERE p.id = $1`, [planId]);
  const row = rows[0];
  if (!row || !row.plan) return 0;
  const status = isDev() ? 'held_dev' : (st.send_to_staff ? 'sent' : 'prepared');
  const today = londonToday();
  let n = 0;
  for (const d of (row.plan.days || [])) {
    const mine = new Set((d.their_shifts || []).map(t => t.room));
    const seen = new Set();
    for (const sh of (d.rostered || [])) {
      if (sh.absent || sh.staff_id === row.staff_id || !mine.has(sh.room) || seen.has(sh.staff_id)) continue;
      seen.add(sh.staff_id);
      const words = `${row.name} is off ${d.date === today ? 'today' : COVER.dayWords(d.date)}. No change for you: the room stays in ratio.`;
      const { rows: a } = await db.query(
        `INSERT INTO absence_cover_actions (plan_id, kind, staff_id, shift_date, payload, words, status)
         VALUES ($1, 'message', $2, $3::date, '{}'::jsonb, $4, $5) RETURNING id`, [planId, sh.staff_id, d.date, words, status]);
      if (status === 'sent') {
        require('../services/notification-dispatcher').notify('rota_changed', 'staff', sh.staff_id, 'A colleague is off', words,
          { relatedTable: 'absence_cover_actions', relatedId: a[0].id, link: '/my-rota.html' });
      }
      n++;
    }
  }
  return n;
}

async function tellLead(db, planId, opts = {}) {
  const st = await getSettings(db);
  const { rows } = await db.query(
    `SELECT p.*, s.first_name, s.preferred_name FROM absence_cover_plans p JOIN staff s ON s.id = p.staff_id WHERE p.id = $1`, [planId]);
  const row = rows[0];
  if (!row) throw Object.assign(new Error('not found'), { status: 404 });
  // b782: told already? A retry (Dograh calling the tool twice, a double tap) tells nobody again. Escalation, the
  // morning delivery, a re-check and the first-time tell all pass opts.skip or opts.due and are not "a retry".
  if (row.lead_told_at && !opts.due && !opts.skip) return { lead_id: row.lead_staff_id, already_told: true, task_id: row.task_id || null };
  if (!row.plan) await makePlan(db, planId);
  const today = LEADS.londonParts(opts.now || new Date()).ymd;   // opts.now: the tests' clock; otherwise now
  const firstDay = ymdOf(row.date_from);
  // b770 — quiet hours: a report that lands overnight is recorded now and the lead is told when they end,
  // unless the absence is for today. Escalation and the morning delivery (opts.due) never wait.
  if (!opts.skip && !opts.due) {
    const hold = LEADS.quietHold(st, firstDay, opts.now || new Date());
    if (hold) {
      await db.query(`UPDATE absence_cover_plans SET lead_due_at = $2, updated_at = now() WHERE id = $1 AND lead_told_at IS NULL`, [planId, hold.toISOString()]);
      return { lead_id: null, held_until: hold.toISOString() };
    }
  }
  // b770 — the leads for that weekday, in order, skipping the absent person, anyone who is off themselves and
  // (when escalating) anyone already asked. No weekday rule = b751's single list, the same every day.
  const tried = new Set(opts.skip || []);
  const picked = await LEADS.leadsFor(db, st, { day: LEADS.ruleDay(firstDay, today), absent: row.staff_id, skip: opts.skip || [] });
  let leads = picked.ids;
  if (!leads.length) {
    const off = await LEADS.offOn(db, picked.day);
    const { rows: m } = await db.query(
      `SELECT id FROM staff WHERE is_active AND role = ANY($1::text[]) AND id <> $2 ORDER BY (role='manager') DESC, id`,
      [MANAGER_ROLES, row.staff_id]);
    const able = m.map(r => r.id).filter(id => !tried.has(id));
    leads = able.filter(id => !off.has(id)).concat(able.filter(id => off.has(id))).slice(0, 1);   // a manager who is in, before one who is off
    picked.from = 'a manager (no lead is set or free for that day)';
  }
  const lead = leads[0] || null;
  if (!lead) return { lead_id: null };
  const leadRule = { day: picked.day, weekday: picked.weekday, from: picked.from, skipped: picked.skipped };
  const { rows: fresh } = await db.query(`SELECT needs_cover, plan FROM absence_cover_plans WHERE id = $1`, [planId]);
  const p = fresh[0].plan || {};
  const name = row.preferred_name || row.first_name;
  const d = COVER.dayWords(String(p.date_from || '').slice(0, 10) || londonToday());
  const gaps = (p.days || []).flatMap(x => (x.gaps || []).map(g => `${g.room} ${g.start}–${g.end}`));
  const link = nestLink(`/ey/staff-cover#plan-${planId}`);   // b774: the lead works from Nest
  const nd = require('../services/notification-dispatcher');
  // b770 — NO COVER NEEDED and the setting says Wren decides: closed straight away. The lead gets an FYI
  // (ordinary importance, no ring), no task and nothing to approve. The reason is counts only. Never while
  // escalating: a plan that reached a lead as a question stays a question.
  if (!fresh[0].needs_cover && st.auto_when_no_cover && !opts.skip && !p.booking_unsure) {   // b782: never when the bookings look incomplete
    const when = p.date_from === p.date_to ? (p.date_from === today ? 'today' : d) : `from ${d}`;
    const fyiTitle = `${name} is off ${when}: no cover needed`;
    const fyiBody = `For information, nothing to approve. ${cap(p.why_words || 'rooms stay in ratio')}.`;
    let fyiId = null;
    try {
      fyiId = await nd.notifyAsync('staff_cover_fyi', 'staff', lead, fyiTitle, fyiBody,
        { priority: 'normal', relatedTable: 'absence_cover_plans', relatedId: planId, link });
    } catch (e) { console.error('[absence-line] FYI failed:', e.message); }
    // b782: an FYI that did not go is NOT "told". The absence stays open (planned) on the manager's list, the same
    // lead is tried once more in 5 minutes, and after two failures the next lead is told as an ordinary question.
    if (!fyiId) {
      const fails = Object.assign({}, (row.lead_rule && row.lead_rule.fyi_attempts) || {});
      fails[lead] = (fails[lead] || 0) + 1;
      const rule = Object.assign({}, row.lead_rule || {}, { fyi_attempts: fails });
      if (fails[lead] < 2) {
        await db.query(`UPDATE absence_cover_plans SET lead_due_at = now() + interval '5 minutes', lead_rule = $2::jsonb, updated_at = now(),
                status = CASE WHEN status = 'no_cover_needed' THEN 'planned' ELSE status END WHERE id = $1 AND lead_told_at IS NULL`,
          [planId, JSON.stringify(rule)]);
        return { lead_id: null, fyi_failed: true, retry_at: 'in 5 minutes' };
      }
      await db.query(`UPDATE absence_cover_plans SET lead_rule = $2::jsonb, updated_at = now() WHERE id = $1`, [planId, JSON.stringify(rule)]);
      const next = await tellLead(db, planId, { skip: (opts.skip || []).concat([lead]) });
      if (!next.lead_id) await db.query(`UPDATE absence_cover_plans SET lead_due_at = now() + interval '15 minutes' WHERE id = $1 AND lead_told_at IS NULL`, [planId]);
      return Object.assign({ escalated_after_failed_fyi: true }, next);
    }
    // a task raised earlier (the plan needed cover then, and no longer does) is closed with the reason
    if (row.task_id) {
      await db.query(`UPDATE tasks SET status='done', completed_at=now(), completion_note=$2 WHERE id=$1 AND status IN ('open','in_progress')`,
        [row.task_id, `No cover needed any more: ${p.why_words || 'rooms stay in ratio'} (Staff cover).`]).catch(() => {});
    }
    await db.query(
      `UPDATE absence_cover_plans SET lead_staff_id = $2, lead_told_at = now(), lead_notification_id = $3, lead_due_at = NULL, lead_rule = $4::jsonb,
              status = 'no_cover_needed', auto_closed = true, carried_out_at = now(), updated_at = now()
        WHERE id = $1 AND status IN ('recorded','planned','no_cover_needed','waiting_lead')`, [planId, lead, fyiId || null, JSON.stringify(leadRule)]);
    // "it would just need to inform the staff who were working": only once send_to_staff is on
    let roomTold = 0;
    if (st.send_to_staff) {
      const { rows: had } = await db.query(`SELECT 1 FROM absence_cover_actions WHERE plan_id = $1 AND kind = 'message' LIMIT 1`, [planId]);
      if (!had.length) roomTold = await roomMessages(db, planId, st);
    }
    return { lead_id: lead, auto_closed: true, notification_id: fyiId, task_id: null, room_messages: roomTold, lead_rule: leadRule };
  }
  const title = `${name} is off${p.date_from === p.date_to ? ' ' + d : ' from ' + d}: ${fresh[0].needs_cover ? 'cover plan ready' : p.booking_unsure ? 'please check the bookings' : 'no cover needed'}`;
  const body = fresh[0].needs_cover
    ? `Short: ${gaps.join(', ')}. ${p.summary || ''} Approve the plan, change it, or say you'll sort it.`
    : p.booking_unsure ? 'Wren found no gap, but the bookings for that day look incomplete, so it cannot be sure. Please check the room, then approve or sort it yourself.'
    : 'Rooms stay in ratio. Approve to let the room know, or sort it yourself.';
  // b750: the dispatcher applies each person's notification rules (when b750 is installed it decides ring/buzz/quiet).
  // b770 — on their phone, not just the bell. Before 09:00 on the day cover is needed it is marked urgent:
  // it goes past the person's quiet hours and the push rings (stays on screen, vibrates; the dispatcher's
  // _isRing reads this priority for Staff cover plans only). Later in the day, or for a future day, an ordinary
  // high-priority buzz. Title and body carry a name, dates, times and rooms: never the reason.
  const nowHm = LEADS.londonParts(opts.now || new Date()).hm;
  const ring = firstDay <= today && nowHm < '09:00';
  let notifId = null;
  try {
    notifId = await nd.notifyAsync('staff_sick_priority', 'staff', lead, title, body,
      Object.assign({ priority: ring ? 'urgent' : 'high', relatedTable: 'absence_cover_plans', relatedId: planId, link },
        ring ? { ignoreQuiet: true, skipDedup: true } : (opts.arrival ? { ignoreQuiet: true, skipDedup: true } : {})));   // b782: a child who was "off" has arrived: opening hours, so quiet hours do not apply
  } catch (e) { console.error('[absence-line] notify failed:', e.message); }
  let taskId = row.task_id;
  try {
    // b770: a task that was closed (the plan did not need cover for a while) is not reopened; a new one is raised
    if (taskId) {
      const { rows: open } = await db.query(`SELECT 1 FROM tasks WHERE id = $1 AND status IN ('open','in_progress')`, [taskId]);
      if (!open.length) taskId = null;
    }
    if (taskId) {
      await db.query(`UPDATE tasks SET owner_staff_id = $2, updated_at = now() WHERE id = $1 AND status IN ('open','in_progress')`, [taskId, lead]);
    } else {
      const { rows: t } = await db.query(
        `INSERT INTO tasks (title, description, status, priority, due_date, owner_staff_id, source, source_ref, linked_to, linked_id, area, category)
         VALUES ($1, $2, 'open', 'high', $3::date, $4, 'absence-line', $5, 'absence_cover_plans', $6, 'staff', 'nursery') RETURNING id`,
        [title, body + ' Open Absences today.', p.date_from || londonToday(), lead, 'plan:' + planId, planId]);
      taskId = t[0].id;
    }
  } catch (e) { console.error('[absence-line] task failed:', e.message); }
  await db.query(
    `UPDATE absence_cover_plans SET lead_staff_id = $2, lead_told_at = now(), lead_notification_id = $3, task_id = $4,
            lead_due_at = NULL, lead_rule = $5::jsonb, auto_closed = false,
            status = CASE WHEN status IN ('recorded','planned','no_cover_needed') THEN 'waiting_lead' ELSE status END, updated_at = now()
      WHERE id = $1`, [planId, lead, notifId || null, taskId || null, JSON.stringify(leadRule)]);
  return { lead_id: lead, notification_id: notifId, task_id: taskId, reach: st.reach, ring, lead_rule: leadRule,
    phone_fallback: st.reach.includes('phone') ? 'not built yet: James ringing the lead is the later outbound phase' : null };
}

/** No answer from the lead in time: the next lead in the list is told (in-app). Runs every 5 minutes. */
async function escalate(db) {
  const st = await getSettings(db);
  const { rows } = await db.query(
    `SELECT id, lead_staff_id, plan FROM absence_cover_plans
      WHERE status = 'waiting_lead' AND lead_told_at < now() - ($1 || ' minutes')::interval AND date_to >= CURRENT_DATE`,
    [String(st.escalate_after_min)]);
  for (const r of rows) {
    const skip = (r.plan && r.plan.escalated_from) || [];
    skip.push(r.lead_staff_id);
    const out = await tellLead(db, r.id, { skip });
    await db.query(`UPDATE absence_cover_plans SET plan = jsonb_set(plan, '{escalated_from}', $2::jsonb) WHERE id = $1`, [r.id, JSON.stringify(skip)]);
    if (!out.lead_id) await db.query(`UPDATE absence_cover_plans SET lead_told_at = now() WHERE id = $1`, [r.id]);
  }
  return rows.length;
}
/** b770 — reports held for the leads' quiet hours: when the time comes, work the plan out again (children may
 *  have been reported off overnight) and tell the lead for that day. */
async function deliverDue(db, now) {
  const { rows } = await db.query(
    `SELECT id FROM absence_cover_plans
      WHERE lead_due_at IS NOT NULL AND lead_due_at <= $1 AND lead_told_at IS NULL
        AND status IN ('recorded','planned','no_cover_needed') ORDER BY id LIMIT 20`, [(now || new Date()).toISOString()]);
  for (const r of rows) {
    try { await makePlan(db, r.id); await tellLead(db, r.id, { due: true, now }); }
    catch (e) { console.error('[absence-line] morning delivery failed for plan', r.id, e.message); }
  }
  return rows.length;
}

/** b770 — the day changes after a plan is made: more children are reported off (a room that was short is fine
 *  now), or children come in after all (a room Wren said was fine is short now). Undecided plans for today and
 *  the next working day are worked out again; when the answer has flipped the lead is told the new answer.
 *  A plan somebody has decided (approved, changed, taken on, done) is never touched. */
async function recheck(db, planId, ropts) {
  const { rows } = await db.query(`SELECT id, status, needs_cover, auto_closed, lead_told_at FROM absence_cover_plans WHERE id = $1`, [planId]);
  const was = rows[0];
  if (!was) return { changed: false };
  const open = was.status === 'waiting_lead' || (was.status === 'no_cover_needed' && was.auto_closed) || ['recorded', 'planned'].includes(was.status);
  if (!open) return { changed: false, why: 'already decided' };
  const p = await makePlan(db, planId);
  if (!!p.needs_cover === !!was.needs_cover || !was.lead_told_at) return { changed: false, needs_cover: p.needs_cover };
  if (p.needs_cover) {
    // it was closed as "no cover needed" and now a room is short: it becomes a question for the lead
    await db.query(`UPDATE absence_cover_plans SET status = 'planned', auto_closed = false, carried_out_at = NULL, updated_at = now() WHERE id = $1`, [planId]);
  }
  const told = await tellLead(db, planId, { due: true, arrival: !!(ropts && ropts.arrival) });
  return { changed: true, needs_cover: p.needs_cover, told };
}
/** b782 — a child reported off (or booked on holiday) has been SIGNED IN. Every open plan for today is worked out
 *  again with that child counted; one that flips from "no cover needed" to short is re-opened and the lead is told
 *  at once (it rings before 09:00 as for any urgent plan; quiet hours do not apply). Called from the sign-in route,
 *  inside the same request. Returns how many plans changed. */
async function recheckToday(db, ymd) {
  const { rows } = await db.query(
    `SELECT id FROM absence_cover_plans
      WHERE date_to >= COALESCE($1::date, CURRENT_DATE) AND date_from <= COALESCE($1::date, CURRENT_DATE) AND lead_told_at IS NOT NULL
        AND (status = 'waiting_lead' OR (status = 'no_cover_needed' AND auto_closed)) ORDER BY id LIMIT 20`, [ymd || null]);
  let n = 0;
  for (const r of rows) { try { if ((await recheck(db, r.id, { arrival: true })).changed) n++; } catch (e) { console.error('[absence-line] arrival recheck failed for plan', r.id, e.message); } }
  return n;
}
async function recheckOpen(db) {
  const { rows } = await db.query(
    `SELECT id FROM absence_cover_plans
      WHERE date_to >= CURRENT_DATE AND date_from <= CURRENT_DATE + 3 AND lead_told_at IS NOT NULL
        AND (status = 'waiting_lead' OR (status = 'no_cover_needed' AND auto_closed)) ORDER BY id LIMIT 10`);
  let n = 0;
  for (const r of rows) { try { if ((await recheck(db, r.id)).changed) n++; } catch (e) { console.error('[absence-line] recheck failed for plan', r.id, e.message); } }
  return n;
}

if (!process.env.B751_NO_TIMER) {
  const tick = async () => {
    const db = getPool();
    if (!(await LEADS.moduleOn(db))) return;     // b770: nothing runs for a setting that has not switched the module on
    await deliverDue(db).catch(e => console.error('[absence-line] morning delivery:', e.message));
    await recheckOpen(db).catch(e => console.error('[absence-line] recheck:', e.message));
    await escalate(db).catch(e => console.error('[absence-line] escalate:', e.message));
  };
  const t = setInterval(() => tick().catch(e => console.error('[absence-line] timer:', e.message)), 5 * 60000);
  if (t.unref) t.unref();
}

// ── carrying out a decided plan ────────────────────────────────────────────────────────────────
function agencyEmail(contact, step, day, settingName) {
  return {
    to: contact && contact.email || null,
    subject: `Cover request: ${step.room}, ${COVER.dayWords(day)} ${step.start}–${step.end}`,
    body: [`Hello,`, ``,
      `Could you send a qualified practitioner to ${settingName} on ${COVER.dayWords(day)}, ${step.start} to ${step.end}, to work in our ${step.room}?`,
      `Level 3 or above, with a current DBS on the update service, please. They will be counted in ratio.`,
      `Please reply with the name of the person and their DBS number so we can check them before they arrive.`, ``,
      `Thank you,`, settingName].join('\n'),
  };
}
function agencyScript(contact, step, day, settingName) {
  return [
    `Hello, this is James, ringing for ${settingName} in Ealing.`,
    `We need cover on ${COVER.dayWords(day)}, from ${step.start} to ${step.end}, in our ${step.room}.`,
    `We need someone qualified to level 3 or above, with a DBS on the update service.`,
    `Do you have anyone? [If yes:] Could I have their first name, and could you email their details and DBS number to the office?`,
    `[If no:] Thank you. Could you let us know by email if anyone becomes free?`,
    `Thank you, goodbye.`,
    `(James must not give the absent person's name or the reason for the absence.)`,
  ].join('\n');
}

async function carryOut(db, planId, steps, by) {
  const { rows } = await db.query(`SELECT * FROM absence_cover_plans WHERE id = $1`, [planId]);
  const row = rows[0];
  const st = await getSettings(db);
  const { rows: sn } = await db.query(`SELECT value FROM settings WHERE key IN ('nursery_name','setting_name') LIMIT 1`).catch(() => ({ rows: [] }));
  const settingName = (sn[0] && sn[0].value) || 'Your Nursery';
  const contacts = new Map((await db.query(`SELECT * FROM cover_contacts`)).rows.map(c => [c.id, c]));
  const made = [];
  const msgStatus = isDev() ? 'held_dev' : (st.send_to_staff ? 'sent' : 'prepared');
  const add = async (kind, f) => {
    const { rows: a } = await db.query(
      `INSERT INTO absence_cover_actions (plan_id, kind, staff_id, cover_contact_id, shift_date, payload, words, status)
       VALUES ($1,$2,$3,$4,$5::date,$6::jsonb,$7,$8) RETURNING id, kind, status`,
      [planId, kind, f.staff_id || null, f.cover_contact_id || null, f.shift_date || null, JSON.stringify(f.payload || {}), f.words || null, f.status || 'proposed']);
    made.push(a[0]);
    return a[0];
  };
  const message = async (staffId, day, words) => {
    const a = await add('message', { staff_id: staffId, shift_date: day, words, status: msgStatus });
    if (msgStatus === 'sent') {
      require('../services/notification-dispatcher').notify('rota_changed', 'staff', staffId, 'Cover change', words,
        { relatedTable: 'absence_cover_actions', relatedId: a.id, link: '/my-rota.html' });
    }
  };
  for (const { day, step } of steps) {
    if (step.kind === 'rota_move' || step.kind === 'rota_extend' || step.kind === 'rota_add') {
      const words = COVER.stepWords(step);
      await add(step.kind, { staff_id: step.staff_id, shift_date: day, payload: { change: step.change, room: step.room, start: step.start, end: step.end, was: step.was || null }, words });
      await message(step.staff_id, day, `Cover on ${COVER.dayWords(day)}: ${step.kind === 'rota_move' ? `please work in the ${step.room} ${step.start}–${step.end}`
        : step.kind === 'rota_extend' ? `please work ${step.start}–${step.end}` : `can you come in ${step.start}–${step.end} in the ${step.room}?`}. ${row.lead_staff_id ? 'From the absence lead.' : ''}`.trim());
    } else if (step.kind === 'bank_request') {
      const c = contacts.get(step.cover_contact_id);
      await add('bank_request', { cover_contact_id: step.cover_contact_id, shift_date: day, status: 'prepared',
        payload: { phone: c && c.phone, room: step.room, start: step.start, end: step.end },
        words: `Text to ${step.name}: "Hello, it's ${settingName}. Are you free ${COVER.dayWords(day)} ${step.start}–${step.end} in our ${step.room}? Please reply yes or no."` });
    } else if (step.kind === 'agency_email') {
      const c = contacts.get(step.cover_contact_id);
      await add('agency_email', { cover_contact_id: step.cover_contact_id, shift_date: day, status: 'prepared',
        payload: agencyEmail(c, step, day, settingName), words: `Email draft to ${step.name}` });
      await add('agency_call', { cover_contact_id: step.cover_contact_id, shift_date: day, status: 'prepared',
        payload: { phone: c && c.phone, script: agencyScript(c, step, day, settingName), outbound: 'later phase: James does not dial yet' },
        words: `Phone script for James to ring ${step.name} (outbound calls are a later phase)` });
    } else if (step.kind === 'unfilled') {
      await add('network_request', { shift_date: day, status: 'prepared',
        payload: { room: step.room, start: step.start, end: step.end, short: step.short, task: 2102 },
        words: `Ask the local staff network (coming): ${step.room} ${step.start}–${step.end}` });
    }
  }
  // "just let the other staff know if we're fine": the room team gets one line, prepared the same way
  if (!row.needs_cover) {
    const days = (row.plan && row.plan.days) || [];
    for (const d of days) {
      for (const sh of (d.rostered || []).filter(x => !x.absent && x.staff_id !== row.staff_id && (d.their_shifts || []).some(t => t.room === x.room))) {
        await message(sh.staff_id, d.date, `${COVER.dayWords(d.date)}: one of the team is off; staffing is fine, no change for you.`);
      }
    }
  }
  return made;
}

async function applyRotaAction(db, action, by) {
  const ch = (action.payload && action.payload.change) || {};
  if (action.kind === 'rota_move') {
    await db.query(`UPDATE rota_shifts SET covers = $2::jsonb WHERE id = $1`, [ch.shift_id, JSON.stringify(ch.covers || [])]);
    return ch.shift_id;
  }
  if (action.kind === 'rota_extend') {
    await db.query(`UPDATE rota_shifts SET planned_start = $2::time, planned_end = $3::time, covers = $4::jsonb WHERE id = $1`,
      [ch.shift_id, ch.planned_start, ch.planned_end, JSON.stringify(ch.covers || [])]);
    return ch.shift_id;
  }
  if (action.kind === 'rota_add') {
    const { rows } = await db.query(
      `INSERT INTO rota_shifts (rota_week_id, staff_id, shift_date, planned_start, planned_end, room_id, source, notes)
       VALUES ($1,$2,$3::date,$4::time,$5::time,$6,'absence-line',$7) RETURNING id`,
      [await COVER.rotaWeekId(db, ch.shift_date), ch.staff_id, ch.shift_date, ch.planned_start, ch.planned_end, ch.room_id,
        `Cover (absence line plan ${action.plan_id}), confirmed by staff ${by}`]);
    return rows[0].id;
  }
  return null;
}

// ═════════════════════════════════════ ROOST ═══════════════════════════════════════════════════
router.use(authenticate);
router.use(async (req, res, next) => {
  const u = req.user || {};
  if (!u.id || u.role === 'parent' || u.parent_id || u.type === 'parent') return res.status(403).json({ error: 'Forbidden' });
  if (req.viewAs || u.vas) return res.status(403).json({ error: 'Absences cannot be opened while viewing as somebody else.' });
  try {
    const db = getPool();
    const st = await getSettings(db);
    // b770: a lead is anybody named in the single list or in any weekday's list
    req.isLead = LEADS.allLeadIds(st).has(Number(u.id));
    req.isManager = MANAGER_ROLES.includes(u.role);
    req.absenceSettings = st;
    req.staffCoverOn = await LEADS.moduleOn(db);
  } catch (e) { return res.status(500).json({ error: 'Could not read the absence settings.' }); }
  res.set('Cache-Control', 'private, no-store');
  next();
});
const fail = (res, e, where) => {
  // b770: the module switched on in a schema that has not had its two migrations (42P01 = no such table,
  // 42703 = no such column): a plain answer, not a crash.
  if (e && (e.code === '42P01' || e.code === '42703')) return res.status(503).json({ error: 'Staff cover is switched on, but this setting\'s database has not been updated for it yet. Ask whoever looks after Wren to run the Staff cover update.', needs_update: true });
  if (!e.status) console.error(`[absence-line] ${where}:`, e.message);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Try again.' });
};
// Roost is where absences are managed. Seed (staff's own phones) reaches only /module and /mine below.
// b774: Nest (the EY portal, host kind 'learning') is a third door: it reaches only the NEST_OK routes below, with the permission.
const onNest = req => req._portal === 'learning';
const onRoost = req => req._portal !== 'hr' && !onNest(req);

// ── b770: the module, for every signed-in member of staff ───────────────────────────────────────────────
/* Is Staff cover switched on here, and is there a phone line? Any staff member may ask (Seed's "I'm off"
   page and the Roost pages both start with this). Nothing about anybody's absence is in the answer. */
router.get('/module', (req, res) => {
  const st = req.absenceSettings;
  res.json({ on: req.staffCoverOn, line_on: st.enabled, can_switch: req.isManager && onRoost(req),
    phone: st.staff_phone || null, phone_connected: !!st.staff_phone,
    phone_words: st.staff_phone ? `Phone line: ${st.staff_phone}` : 'Phone line: not connected' });
});
/* Switch the module on or off (managers, on Roost). The flag row is made if this setting has never had one. */
router.put('/module', express.json(), async (req, res) => {
  try {
    if (!req.isManager || !onRoost(req)) return res.status(403).json({ error: 'Managers only, in Roost.' });
    const on = !!(req.body && req.body.on);
    await getPool().query(
      `INSERT INTO feature_flags (key, is_enabled, enabled_at, enabled_by, notes) VALUES ('staff_cover', $1, CASE WHEN $1 THEN now() END, $2, 'b770 Staff cover module')
       ON CONFLICT (key) DO UPDATE SET is_enabled = EXCLUDED.is_enabled, enabled_by = EXCLUDED.enabled_by,
             enabled_at = CASE WHEN EXCLUDED.is_enabled AND NOT feature_flags.is_enabled THEN now() ELSE feature_flags.enabled_at END`,
      [on, req.user.id]);
    LEADS.forgetModule();
    res.json({ ok: true, on });
  } catch (e) { fail(res, e, 'module switch'); }
});
// Everything below needs the module on. A setting that has not switched it on gets a plain answer, never a 500
// (its schema may not even have the tables).
router.use((req, res, next) => req.staffCoverOn ? next()
  : res.status(404).json({ error: 'Staff cover is not switched on.', module_off: true }));

/* "Report that I'm off" (Seed, and Roost for a manager reporting themselves). The person is the signed-in
   person, from the token: there is no staff id in the request. Same record path as a James call. */
router.post('/mine', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const st = req.absenceSettings;
    if (!st.enabled) return res.status(409).json({ error: 'Reporting an absence here is switched off. Ring the nursery instead.' });
    const today = londonToday();
    const from = YMD.test(b.date_from || '') ? b.date_from : today;
    const to = YMD.test(b.date_to || '') ? b.date_to : from;
    if (to < from) return res.status(400).json({ error: 'The last day is before the first day.' });
    if (from < today) return res.status(400).json({ error: 'The first day cannot be in the past. Speak to your manager about a day that has gone.' });
    const days = Math.round((new Date(to + 'T12:00:00Z') - new Date(from + 'T12:00:00Z')) / 86400000) + 1;
    if (days > 14) return res.status(400).json({ error: 'Up to 14 days at a time. For longer, speak to your manager.' });
    if (!REASONS.includes(b.reason_category)) return res.status(400).json({ error: 'Choose unwell, family or something else.' });
    const db = getPool();
    // the same day reported twice (a double tap, or after a phone call): say so instead of making a second record
    const { rows: dup } = await db.query(
      `SELECT id FROM absence_cover_plans WHERE staff_id = $1 AND status <> 'cancelled' AND date_from <= $3::date AND date_to >= $2::date LIMIT 1`,
      [req.user.id, from, to]);
    if (dup.length) return res.status(409).json({ error: 'You have already reported being off for some of those days. Your manager has it.', already: true });
    const out = await recordAbsence(db, { staff_id: req.user.id, date_from: from, date_to: to, part_day: b.part_day, reason_category: b.reason_category,
      expected_return: b.expected_return, note: b.note, channel: 'seed', identified_by: 'self' });
    if (out.already) return res.status(409).json({ error: 'You have already reported being off for some of those days. Your manager has it.', already: true });
    let needs = null, held = false, told = false;
    try {
      const p = await makePlan(db, out.plan_id);
      needs = p.needs_cover;
      const t = await tellLead(db, out.plan_id);
      held = !!t.held_until; told = !!t.lead_id || held;
    } catch (e) { console.error('[absence-line] plan after a Seed report failed (the absence is recorded):', e.message); }
    // Never say somebody has been told when they have not.
    if (!told) return res.json({ ok: true, id: out.plan_id, not_told: true,
      words: 'Recorded, but Wren could not pass it to the person who sorts absences. Please ring the nursery as well, so somebody knows.' });
    // What the person is told: that it is recorded and who will see it. Never the plan or a colleague's name.
    res.json({ ok: true, id: out.plan_id,
      words: held ? 'Recorded. The person who sorts absences will see it first thing in the morning.'
        : needs === false ? 'Recorded. The nursery is fine for staff, so there is nothing more for you to do.'
        : 'Recorded. The person who sorts absences has been told and will be in touch if they need you.' });
  } catch (e) { fail(res, e, 'mine'); }
});
/* My own reports: dates, the part of the day and where it has got to. Not the cover plan. */
router.get('/mine', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT id, date_from::text, date_to::text, part_day, reason_category, note, channel, expected_return::text, created_at,
              CASE WHEN status = 'cancelled' THEN 'cancelled' WHEN lead_told_at IS NULL AND lead_due_at IS NOT NULL THEN 'waiting_morning'
                   WHEN lead_told_at IS NULL THEN 'recorded' ELSE 'seen' END AS stage
         FROM absence_cover_plans WHERE staff_id = $1 AND status <> 'cancelled' AND date_to >= CURRENT_DATE - 30 ORDER BY date_from DESC, id DESC LIMIT 20`, [req.user.id]);
    res.json({ reports: rows, today: londonToday() });
  } catch (e) { fail(res, e, 'mine list'); }
});

// ── b774: my own absence-line code. Any member of staff, from Nest or Seed (or Roost), about THEMSELVES only ──────
/* The code lets James write an absence for me over the phone, so changing it asks for my normal PIN again (a
   signed-in tablet is not proof it is me). The digits are never stored, logged or sent back. The PIN is only
   read, never written. */
const _pinTries = new Map();   // staff id -> [timestamps of wrong PINs in the last 10 minutes]
function pinLocked(id) { const now = Date.now(); const l = (_pinTries.get(id) || []).filter(t => now - t < 600000); _pinTries.set(id, l); return l.length >= 5; }
router.get('/code', async (req, res) => {
  try {
    const st = req.absenceSettings;
    const c = await ACODE.statusFor(getPool(), req.user.id);
    res.json({ is_set: c.is_set, set_at: c.set_at, locked: c.locked, length: st.code_length, phrase: st.james_phrase, phone: st.staff_phone || '',
      on: req.staffCoverOn, phone_on: !!(st.staff_phone || st.vapi_enabled) });
  } catch (e) { fail(res, e, 'code status'); }
});
router.put('/code', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const db = getPool();
    if (pinLocked(req.user.id)) return res.status(429).json({ error: 'Too many wrong PINs. Wait ten minutes and try again.' });
    const { rows } = await db.query(`SELECT pin_hash FROM staff WHERE id = $1 AND is_active`, [req.user.id]);
    const okPin = !!(rows[0] && rows[0].pin_hash && b.pin && await bcrypt.compare(String(b.pin), rows[0].pin_hash));
    if (!okPin) { const l = _pinTries.get(req.user.id) || []; l.push(Date.now()); _pinTries.set(req.user.id, l); return res.status(403).json({ error: 'That is not your PIN.' }); }
    _pinTries.delete(req.user.id);
    if (String(b.code || '') !== String(b.code_again || '')) return res.status(400).json({ error: 'The two codes are not the same.' });
    const r = await ACODE.setCode(db, req.user.id, b.code, req.absenceSettings);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json({ ok: true, words: 'Your absence-line code is set. Nobody can see it, not even a manager. If you forget it, a manager can reset it and you set a new one.' });
  } catch (e) { fail(res, e, 'code set'); }
});

// ── the rest ─────────────────────────────────────────────────────────────────────────────────────────────
/* Roost: absence leads and managers. NEST (b774): the lead works from the EY portal with the permission
   staff_cover_lead, and ONLY the routes the Nest page needs, each checked here on the server. Settings, contacts,
   the module switch and code resets are Roost's. Seed reaches none of this. */
const NEST_OK = [
  ['GET', /^\/access$/], ['GET', /^\/today$/], ['GET', /^\/staff$/], ['POST', /^\/record$/],
  ['POST', /^\/plans\/\d+\/(recheck|replan|decide)$/], ['POST', /^\/actions\/\d+\/(confirm|decline|ring)$/],
];
router.use(async (req, res, next) => {
  if (onNest(req)) {
    if (!NEST_OK.some(([m, re]) => m === req.method && re.test(req.path))) return res.status(403).json({ error: 'That part of Staff cover is in Roost.' });
    let ok = false;
    try { ok = await hasCapability(req.user, 'staff_cover_lead'); } catch (_) { ok = false; }
    if (!ok) return res.status(403).json({ error: 'Staff cover in Nest needs the Staff cover permission. Ask a manager.' });
    req.nestLead = true;
    return next();
  }
  if (!onRoost(req)) return res.status(403).json({ error: 'Absences are managed in Roost.' });
  if (!req.isLead && !req.isManager) return res.status(403).json({ error: 'Absence leads and managers only.' });
  next();
});

router.get('/access', (req, res) => res.json({ ok: true, lead: req.isLead || !!req.nestLead, manager: req.isManager, nest: !!req.nestLead }));

/** b774 — who may work Staff cover in Nest: managers (always) and anybody granted staff_cover_lead. */
async function leadHolders(db) {
  const { rows } = await db.query(
    `SELECT s.id FROM staff s WHERE s.is_active AND (s.role = ANY($1::text[])
        OR s.id IN (SELECT sc.staff_id FROM staff_capabilities sc JOIN capabilities c ON c.id = sc.capability_id WHERE c.key = 'staff_cover_lead'))`, [MANAGER_ROLES]);
  return new Set(rows.map(r => r.id));
}

router.get('/settings', async (req, res) => {
  try {
    const db = getPool();
    const st = req.absenceSettings;
    const named = [...LEADS.allLeadIds(st)];   // b770: everybody in the single list or any weekday's list
    const { rows: leads } = named.length ? await db.query(
      `SELECT id, first_name, preferred_name, last_name, role, (phone IS NOT NULL AND phone <> '') AS has_phone FROM staff WHERE id = ANY($1::int[])`, [named]) : { rows: [] };
    const { rows: staff } = await db.query(
      `SELECT id, COALESCE(preferred_name, first_name) AS first_name, last_name, role, (pin_hash IS NOT NULL) AS has_pin FROM staff
        WHERE is_active AND COALESCE(terminated,false) = false AND COALESCE((to_jsonb(staff)->>'is_demo')::boolean,false) = false
        ORDER BY first_name, last_name`);
    // b774: who holds the Staff cover permission (managers always do); a lead must hold it and have a Nest sign-in
    const holders = await leadHolders(db);
    for (const c of staff) c.holds = holders.has(c.id);
    for (const l of leads) { l.holds = holders.has(l.id); }
    // Absences today lives in Roost, which is a person allowlist: a lead who is not on it cannot open the page.
    const RA = require('../lib/roost-allowlist');
    for (const l of leads) l.roost_ok = await RA.isRoostAllowed(l.id).catch(() => false);
    // b770: how many phones each lead has signed up for notifications, and from which app (counts only). A lead
    // with none gets the bell in Roost and nothing on their phone, which the page says plainly.
    let phones = [];
    try {
      ({ rows: phones } = named.length ? await db.query(
        `SELECT staff_id, count(*) FILTER (WHERE portal IS NOT NULL AND portal NOT IN ('hr','learning'))::int AS roost,
              count(*) FILTER (WHERE portal = 'learning')::int AS nest, count(*) FILTER (WHERE portal IS NULL OR portal = 'hr')::int AS seed
           FROM push_subscriptions WHERE staff_id = ANY($1::int[]) GROUP BY staff_id`, [named]) : { rows: [] });
    } catch (_) { phones = []; }
    for (const l of leads) { const ph = phones.find(x => x.staff_id === l.id); l.phones_roost = ph ? ph.roost : 0; l.phones_nest = ph ? ph.nest : 0; l.phones_seed = ph ? ph.seed : 0; }
    res.json({ settings: st, leads: st.lead_ids.map(id => leads.find(l => l.id === id)).filter(Boolean), people: leads, candidates: staff,
      weekdays: LEADS.WEEKDAYS, senior_word: LEADS.SENIOR, can_edit: req.isManager, dev: isDev(),
      vapi_enabled: st.vapi_enabled });
  } catch (e) { fail(res, e, 'settings'); }
});

router.put('/settings', express.json(), async (req, res) => {
  try {
    if (!req.isManager) return res.status(403).json({ error: 'Managers only.' });
    const b = req.body || {};
    const cur = req.absenceSettings;
    // b774: a lead (single list or any weekday) must hold the Staff cover permission. Only NEW names are checked, so
    // saving some other part of the page never trips over a lead who was set before the permission existed.
    if (b.lead_ids !== undefined || b.lead_rules !== undefined) {
      const holders = await leadHolders(getPool());
      const known = LEADS.allLeadIds(cur);
      const asked = LEADS.allLeadIds({ lead_ids: Array.isArray(b.lead_ids) ? b.lead_ids.map(Number) : cur.lead_ids,
        lead_rules: b.lead_rules === undefined ? cur.lead_rules : LEADS.cleanRules(b.lead_rules) });
      const lacking = [...asked].filter(id => !holders.has(id) && !known.has(id));
      if (lacking.length) {
        const { rows: nm } = await getPool().query(`SELECT COALESCE(preferred_name, first_name) AS n FROM staff WHERE id = ANY($1::int[])`, [lacking]);
        return res.status(400).json({ error: `${nm.map(r => r.n).join(', ')} ${nm.length === 1 ? 'does' : 'do'} not have the Staff cover permission yet. Give it first (Who can work Staff cover in Nest), then choose them.`, lacking });
      }
    }
    const next = {
      enabled: b.enabled === undefined ? cur.enabled : !!b.enabled,
      lead_ids: Array.isArray(b.lead_ids) ? [...new Set(b.lead_ids.map(Number).filter(n => n > 0))].slice(0, 6) : cur.lead_ids,
      reach: Array.isArray(b.reach) ? b.reach.filter(x => ['app', 'phone'].includes(x)) : cur.reach,
      escalate_after_min: Number(b.escalate_after_min) > 0 ? Math.min(120, Number(b.escalate_after_min)) : cur.escalate_after_min,
      send_to_staff: cur.send_to_staff,                    // not settable here: the owner's decision (NOTES)
      agency_calls_by_james: cur.agency_calls_by_james,
      // b770
      auto_when_no_cover: b.auto_when_no_cover === undefined ? cur.auto_when_no_cover : !!b.auto_when_no_cover,
      lead_rules: b.lead_rules === undefined ? cur.lead_rules : LEADS.cleanRules(b.lead_rules),
      quiet: b.quiet === undefined ? cur.quiet : LEADS.cleanQuiet(b.quiet),
      staff_phone: cur.staff_phone,                        // read-only here: set when the phone line is connected (b770-phone-go-live.md)
      vapi_enabled: cur.vapi_enabled,                      // b774: not settable here: the owner's one yes (b774-go-live.md)
      ...ACODE.codeSettings(Object.assign({}, cur, b.code_length === undefined && b.max_wrong_per_call === undefined && b.max_wrong_per_day === undefined && b.james_phrase === undefined ? {} : {
        code_length: b.code_length === undefined ? cur.code_length : b.code_length,
        max_wrong_per_call: b.max_wrong_per_call === undefined ? cur.max_wrong_per_call : b.max_wrong_per_call,
        max_wrong_per_day: b.max_wrong_per_day === undefined ? cur.max_wrong_per_day : b.max_wrong_per_day,
        james_phrase: b.james_phrase === undefined ? cur.james_phrase : b.james_phrase })),
    };
    await getPool().query(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('absence_line', $1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [JSON.stringify(settingsToStore(next)), req.user.id]);
    res.json({ ok: true, settings: next });
  } catch (e) { fail(res, e, 'settings save'); }
});

/* b774 — the permission, and the codes. Managers, in Roost only (the guard sends Nest away from these). */
router.post('/lead-permission', express.json(), async (req, res) => {
  try {
    if (!req.isManager) return res.status(403).json({ error: 'Managers only.' });
    const id = intOf(req.body && req.body.staff_id), grant = !!(req.body && req.body.grant);
    if (!id) return res.status(400).json({ error: 'Choose a person.' });
    const db = getPool();
    const { rows: who } = await db.query(`SELECT id, role FROM staff WHERE id = $1 AND is_active`, [id]);
    if (!who[0]) return res.status(404).json({ error: 'Not found.' });
    if (grant) {
      await db.query(`INSERT INTO staff_capabilities (staff_id, capability_id, level, granted_by)
                      SELECT $1, id, 'manage', $2 FROM capabilities WHERE key = 'staff_cover_lead' ON CONFLICT (staff_id, capability_id) DO NOTHING`, [id, req.user.id]);
    } else {
      if (LEADS.allLeadIds(req.absenceSettings).has(id)) return res.status(409).json({ error: 'They are still named as a lead. Take them off the leads first.' });
      await db.query(`DELETE FROM staff_capabilities WHERE staff_id = $1 AND capability_id IN (SELECT id FROM capabilities WHERE key = 'staff_cover_lead')`, [id]);
    }
    res.json({ ok: true, holds: grant || MANAGER_ROLES.includes(who[0].role) });
  } catch (e) { fail(res, e, 'lead permission'); }
});
router.get('/codes', async (req, res) => {
  try { res.json({ codes: await ACODE.listStatus(getPool()) }); } catch (e) { fail(res, e, 'codes'); }
});
router.post('/codes/:id/reset', async (req, res) => {
  try {
    if (!req.isManager) return res.status(403).json({ error: 'Managers only.' });
    const id = intOf(req.params.id);
    if (!id) return res.status(400).json({ error: 'Choose a person.' });
    await ACODE.resetCode(getPool(), id, req.user.id);
    res.json({ ok: true, words: 'Cleared. They set a new code in Nest, More, My absence line code.' });
  } catch (e) { fail(res, e, 'code reset'); }
});

// cover contacts — bank staff, agencies, other settings
router.get('/contacts', async (req, res) => {
  try {
    const { rows } = await getPool().query(`SELECT * FROM cover_contacts ORDER BY active DESC, kind, name`);
    const { rows: rooms } = await getPool().query(`SELECT id, name FROM rooms ORDER BY id`);
    res.json({ contacts: rows, rooms });
  } catch (e) { fail(res, e, 'contacts'); }
});
function contactFields(b) {
  const kind = ['bank_staff', 'agency', 'other_setting'].includes(b.kind) ? b.kind : null;
  if (!kind) throw Object.assign(new Error('Choose bank staff, agency or another setting.'), { status: 400 });
  const name = clip(b.name, 120);
  if (!name) throw Object.assign(new Error('A name is needed.'), { status: 400 });
  const lvl = b.qualification_level === '' || b.qualification_level == null ? null : parseInt(b.qualification_level, 10);
  const cost = b.cost_per_hour === '' || b.cost_per_hour == null ? null : Number(b.cost_per_hour);
  return [kind, name, clip(b.phone, 40), clip(b.email, 160),
    (Array.isArray(b.room_ids) ? b.room_ids : []).map(Number).filter(n => n > 0), clip(b.ages, 80),
    Number.isInteger(lvl) && lvl >= 0 && lvl <= 8 ? lvl : null, Number.isFinite(cost) && cost >= 0 ? cost : null,
    clip(b.notes, 500), b.active === undefined ? true : !!b.active];
}
router.post('/contacts', express.json(), async (req, res) => {
  try {
    const f = contactFields(req.body || {});
    const { rows } = await getPool().query(
      `INSERT INTO cover_contacts (kind, name, phone, email, room_ids, ages, qualification_level, cost_per_hour, notes, active, created_by)
       VALUES ($1,$2,$3,$4,$5::int[],$6,$7,$8,$9,$10,$11) RETURNING *`, f.concat([req.user.id]));
    res.json({ ok: true, contact: rows[0] });
  } catch (e) { fail(res, e, 'contact add'); }
});
router.put('/contacts/:id', express.json(), async (req, res) => {
  try {
    const f = contactFields(req.body || {});
    const { rows } = await getPool().query(
      `UPDATE cover_contacts SET kind=$1, name=$2, phone=$3, email=$4, room_ids=$5::int[], ages=$6, qualification_level=$7,
              cost_per_hour=$8, notes=$9, active=$10, updated_at=now() WHERE id=$11 RETURNING *`, f.concat([intOf(req.params.id)]));
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true, contact: rows[0] });
  } catch (e) { fail(res, e, 'contact save'); }
});

// Absences today (and history)
router.get('/today', async (req, res) => {
  try {
    const db = getPool();
    const day = YMD.test(req.query.date || '') ? req.query.date : londonToday();
    const histDays = Math.min(90, intOf(req.query.history) || 30);
    const cols = `p.id, p.staff_id, p.date_from::text, p.date_to::text, p.part_day, p.reason_category, p.expected_return::text, p.note,
                  p.channel, p.status, p.needs_cover, p.plan_text, p.plan, p.lead_staff_id, p.lead_told_at, p.decided_by, p.decided_at,
                  p.decision, p.decision_note, p.carried_out_at, p.created_at,
                  p.auto_closed, p.why_words, p.lead_due_at, p.lead_rule,
                  COALESCE(s.preferred_name, s.first_name) AS first_name, s.last_name,
                  COALESCE(l.preferred_name, l.first_name) AS lead_name, COALESCE(d.preferred_name, d.first_name) AS decided_name`;
    const from = `FROM absence_cover_plans p JOIN staff s ON s.id = p.staff_id
                  LEFT JOIN staff l ON l.id = p.lead_staff_id LEFT JOIN staff d ON d.id = p.decided_by`;
    const { rows: today } = await db.query(`SELECT ${cols} ${from} WHERE $1::date BETWEEN p.date_from AND p.date_to AND p.status <> 'cancelled' ORDER BY p.created_at`, [day]);
    const { rows: history } = await db.query(
      `SELECT ${cols} ${from} WHERE ((p.date_to < $1::date AND p.date_from >= $1::date - $2::int) OR p.date_from > $1::date) AND p.status <> 'cancelled'
        ORDER BY p.date_from DESC, p.id DESC LIMIT 60`, [day, histDays]);
    const ids = today.concat(history).map(r => r.id);
    const { rows: acts } = ids.length ? await db.query(
      `SELECT a.*, COALESCE(s.preferred_name, s.first_name) AS staff_name FROM absence_cover_actions a LEFT JOIN staff s ON s.id = a.staff_id
        WHERE a.plan_id = ANY($1::int[]) ORDER BY a.id`, [ids]) : { rows: [] };
    const withActs = r => Object.assign(r, { actions: acts.filter(a => a.plan_id === r.id) });
    res.json({ date: day, today: today.map(withActs), history: history.map(withActs), dev: isDev() });
  } catch (e) { fail(res, e, 'today'); }
});

// A lead or manager records an absence from the app (someone texted, or rang the office)
router.post('/record', express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    const staffId = intOf(b.staff_id);
    if (!staffId || !YMD.test(b.date_from || '')) return res.status(400).json({ error: 'Who, and from which day?' });
    const db = getPool();
    // b770 — the "Record an absence" form on Absences today. Same checks as a person reporting for themselves.
    const to = YMD.test(b.date_to || '') ? b.date_to : b.date_from;
    if (to < b.date_from) return res.status(400).json({ error: 'The last day is before the first day.' });
    if ((new Date(to + 'T12:00:00Z') - new Date(b.date_from + 'T12:00:00Z')) / 86400000 > 13) return res.status(400).json({ error: 'Up to 14 days at a time.' });
    if (b.reason_category && !REASONS.includes(b.reason_category)) return res.status(400).json({ error: 'Choose unwell, family or something else.' });
    const { rows: who } = await db.query(`SELECT 1 FROM staff WHERE id = $1 AND is_active`, [staffId]);
    if (!who.length) return res.status(404).json({ error: 'That person is not on the staff list.' });
    const { rows: dup } = await db.query(
      `SELECT id FROM absence_cover_plans WHERE staff_id = $1 AND status <> 'cancelled' AND date_from <= $3::date AND date_to >= $2::date LIMIT 1`,
      [staffId, b.date_from, to]);
    if (dup.length && !b.even_if_recorded) return res.status(409).json({ error: 'An absence is already recorded for them on some of those days.', already: dup[0].id });
    const out = await recordAbsence(db, { staff_id: staffId, date_from: b.date_from, date_to: to, part_day: b.part_day, reason_category: b.reason_category,
      expected_return: b.expected_return, note: b.note, channel: 'roost', identified_by: 'staff:' + req.user.id, even_if_recorded: !!b.even_if_recorded });
    if (out.already) return res.status(409).json({ error: 'An absence is already recorded for them on some of those days.', already: out.plan_id });
    const p = await makePlan(db, out.plan_id);
    // The lead for the day is told unless the caller says not to (b751 sent tell_lead: true; the form leaves it
    // out, which now means yes). A no-cover day closes itself either way.
    const told = b.tell_lead === false ? null : await tellLead(db, out.plan_id);
    const nobody = !!told && !told.held_until && !told.lead_id;   // b782: say so, never pretend somebody was told
    res.json({ ok: true, plan_id: out.plan_id, needs_cover: p.needs_cover, auto_closed: !!(told && told.auto_closed), held: !!(told && told.held_until),
      not_told: nobody || undefined,
      words: nobody ? 'Recorded, but nobody could be told yet (no lead was free, or the message did not go). It stays on the list; please tell the lead yourself.' : undefined });
  } catch (e) { fail(res, e, 'record'); }
});

/* b770 — who can be picked on the "Record an absence" form: active staff, names only. */
router.get('/staff', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT id, COALESCE(preferred_name, first_name) AS first_name, last_name FROM staff
        WHERE is_active AND COALESCE(terminated,false) = false AND COALESCE((to_jsonb(staff)->>'is_demo')::boolean,false) = false AND role <> 'parent'
        ORDER BY 2, 3`);
    res.json({ staff: rows });
  } catch (e) { fail(res, e, 'staff list'); }
});

/* b770 — work an undecided plan out again now (the register changed: children reported off, or in after all). */
router.post('/plans/:id/recheck', async (req, res) => {
  try { res.json(Object.assign({ ok: true }, await recheck(getPool(), intOf(req.params.id)))); } catch (e) { fail(res, e, 'recheck'); }
});

router.post('/plans/:id/replan', async (req, res) => {
  try { const p = await makePlan(getPool(), intOf(req.params.id)); res.json({ ok: true, plan: p }); } catch (e) { fail(res, e, 'replan'); }
});

/* decide: approve | change (with picks) | sort_myself */
router.post('/plans/:id/decide', express.json(), async (req, res) => {
  const db = getPool();
  try {
    const id = intOf(req.params.id);
    const b = req.body || {};
    const decision = ['approve', 'change', 'sort_myself'].includes(b.decision) ? b.decision : null;
    if (!decision) return res.status(400).json({ error: 'Approve, change or sort it yourself?' });
    const { rows } = await db.query(`SELECT * FROM absence_cover_plans WHERE id = $1`, [id]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (['approved', 'changed', 'lead_sorting', 'done', 'cancelled'].includes(row.status)) return res.status(409).json({ error: 'Already decided.' });
    if (!row.plan) return res.status(409).json({ error: 'No plan yet.' });
    if (row.auto_closed && row.status === 'no_cover_needed') return res.status(409).json({ error: 'No cover was needed, so Wren has already closed this one.' });
    const plan = row.plan;
    let steps = [];
    if (decision === 'sort_myself') {
      await db.query(`UPDATE absence_cover_plans SET status='lead_sorting', decision=$2, decided_by=$3, decided_at=now(), decision_note=$4, updated_at=now() WHERE id=$1`,
        [id, decision, req.user.id, clip(b.note, 300)]);
      if (row.task_id) await db.query(`UPDATE tasks SET owner_staff_id = $2, updated_at = now() WHERE id = $1`, [row.task_id, req.user.id]);
      return res.json({ ok: true, status: 'lead_sorting' });
    }
    (plan.days || []).forEach((d, di) => {
      (d.steps || []).forEach((s, si) => {
        let step = s;
        if (decision === 'change' && Array.isArray(b.picks)) {
          const pick = b.picks.find(p => Number(p.day) === di && Number(p.step) === si);
          if (pick) {
            const alt = (d.alternatives || [])[si];
            const opt = alt && alt.options[Number(pick.option)];
            if (opt) step = Object.assign({}, opt, { gap: s.gap || { room: opt.room, start: opt.start, end: opt.end } });
            if (pick.option === 'skip') step = null;
          }
        }
        if (step) steps.push({ day: d.date, step });
      });
    });
    const made = await carryOut(db, id, steps, req.user.id);
    const status = decision === 'approve' ? 'approved' : 'changed';
    await db.query(`UPDATE absence_cover_plans SET status=$2, decision=$3, decided_by=$4, decided_at=now(), decision_note=$5, carried_out_at=now(), updated_at=now() WHERE id=$1`,
      [id, status, decision, req.user.id, clip(b.note, 300)]);
    if (row.task_id) await db.query(`UPDATE tasks SET description = description || $2, updated_at = now() WHERE id = $1`,
      [row.task_id, `\n${decision === 'approve' ? 'Plan approved' : 'Plan changed'}: confirm the rota rows on Absences today.`]);
    res.json({ ok: true, status, actions: made, sent: isDev() ? 'nothing (dev)' : undefined });
  } catch (e) { fail(res, e, 'decide'); }
});

/* a proposed rota row: the lead confirms it (applied to the rota) or declines it */
// (Express 5: no inline regex in a path, so the word is checked here)
router.post('/actions/:id/:what', async (req, res, next) => {
  if (!['confirm', 'decline'].includes(req.params.what)) return next();
  const db = getPool();
  try {
    const { rows } = await db.query(`SELECT * FROM absence_cover_actions WHERE id = $1`, [intOf(req.params.id)]);
    const a = rows[0];
    if (!a) return res.status(404).json({ error: 'Not found' });
    if (a.status !== 'proposed') return res.status(409).json({ error: 'Already ' + a.status });
    if (req.params.what === 'decline') {
      await db.query(`UPDATE absence_cover_actions SET status='declined', confirmed_by=$2, confirmed_at=now() WHERE id=$1`, [a.id, req.user.id]);
      return res.json({ ok: true, status: 'declined' });
    }
    const shiftId = await applyRotaAction(db, a, req.user.id);
    await db.query(`UPDATE absence_cover_actions SET status='confirmed', confirmed_by=$2, confirmed_at=now(), applied_shift_id=$3 WHERE id=$1`, [a.id, req.user.id, shiftId]);
    const { rows: left } = await db.query(`SELECT count(*)::int AS n FROM absence_cover_actions WHERE plan_id = $1 AND status = 'proposed'`, [a.plan_id]);
    if (!left[0].n) {
      await db.query(`UPDATE absence_cover_plans SET status='done', updated_at=now() WHERE id=$1 AND status IN ('approved','changed')`, [a.plan_id]);
      const { rows: p } = await db.query(`SELECT task_id FROM absence_cover_plans WHERE id = $1`, [a.plan_id]);
      if (p[0] && p[0].task_id) await db.query(`UPDATE tasks SET status='done', completed_at=now(), completion_note='Cover confirmed on the rota (absence line)' WHERE id=$1 AND status IN ('open','in_progress')`, [p[0].task_id]);
    }
    res.json({ ok: true, status: 'confirmed', shift_id: shiftId });
  } catch (e) { fail(res, e, 'action'); }
});

/* HOOK for the later phase: James rings the agency. Refuses until it is built and switched on. */
router.post('/actions/:id/ring', async (req, res) => {
  const st = req.absenceSettings;
  res.status(501).json({ error: 'James does not make outbound calls yet (a later phase).',
    switched_on: st.agency_calls_by_james, script: 'on the action as payload.script' });
});

module.exports = router;
module.exports.recordAbsence = recordAbsence;
module.exports.makePlan = makePlan;
module.exports.tellLead = tellLead;
module.exports.escalate = escalate;
module.exports.deliverDue = deliverDue;     // b770
module.exports.recheck = recheck;
module.exports.recheckOpen = recheckOpen;
module.exports.recheckToday = recheckToday;   // b782
module.exports.sickDetails = sickDetails;
module.exports.getSettings = getSettings;
module.exports.readRef = readRef;
module.exports.makeRef = makeRef;
