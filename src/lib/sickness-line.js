'use strict';
/**
 * sickness-line.js — b667 (28 Nov 2026). Staff ring James; Wren logs it; a return-to-work form closes it.
 *
 * WHAT WAS ALREADY HERE, AND IS REUSED RATHER THAN REBUILT
 *   - The rules. The handbook's sickness rules are rows in `employment_rules` (b318): report by 22:00 the
 *     night before or 06:30 on the day, ring by 16:00 each day, self-certify to 7 days, return-to-work form.
 *     This file reads those rows. It does not keep a second copy of the call-by time.
 *   - The absence. `absence_requests` (request_type 'sick') is Wren's operational absence table: b318's
 *     reported_at / report_timeliness / rtw_form_at columns, b546's rota sync and the Bradford engine all
 *     read it. One phone call makes (or joins) one row there. `hr_absences` is the BrightHR record and is
 *     not written: it has no status, and its unique key is the BrightHR import's.
 *   - The ratio engine (services/ratio-engine), the notification dispatcher, the tasks table, and the
 *     local-only model client (lib/sovereign-model), which refuses any host that is not on our network.
 *
 * WHAT THIS FILE ADDS
 *   - sickness_reports: what the caller said (the reasons template), the transcript, the local-model
 *     write-up, whether the call was after the call-by time, the rota gap and the ratio answer.
 *   - return_to_work_forms: the form, signed by the manager and by the member of staff.
 *   - staff_timeline: one plain line per event, for b668's nursery map.
 *
 * THREE RULES THAT ARE NOT NEGOTIABLE IN HERE
 *   1. James is never told anything about the caller. Every `say` string below is an instruction or a
 *      rule of the setting. None carries a name, a date of birth, a shift, or a record.
 *   2. A failed identity check and an unknown name give the SAME answer, so the line cannot be used to
 *      find out who works here.
 *   3. Health information stays in sickness_reports / return_to_work_forms. A notification, a task, a
 *      timeline line and a log line carry a staff id, dates and times, and nothing about anybody's health.
 *
 * TENANT-AWARE: no schema is named. Every query runs on the pool's search_path (PG_SCHEMA).
 */

const ER = require('./employment-rules');
const ruleSvc = require('../services/employment-rules-service');
const SCRIPT = require('./sickness-script');   // b703 — the one copy of what James says

const DEFAULTS = Object.freeze({
  enabled: true,
  hour_before_shift: true,    // call by the rule's time, or an hour before your shift if that is earlier
  dv_clear_hours: 48,
  sickness_number: '',        // blank = the setting's main number
  james_number: '',
  menu_option: 'staff sickness',
  rtw_auto_task: false,   // b703 (the owner, 3 Dec): off until he turns it on
});
// Used only where a setting has no employment_rules rows at all (a fresh install). LADN's handbook rows
// say 06:30 and 22:00, and those win.
const FALLBACK_RULES = Object.freeze({ same_day: '07:00', prev_evening: '', report_to: 'the manager on duty', daily_contact_by: '', self_cert_days: 7 });

const CATEGORIES = ['cold_flu', 'stomach', 'headache_migraine', 'injury', 'back_muscle', 'mental_health', 'chest_breathing',
  'infection', 'pregnancy_related', 'hospital_or_operation', 'other', 'prefer_not_to_say'];
const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

// ── small helpers ───────────────────────────────────────────────────────────────────────────────
async function readSetting(db, key) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0] ? rows[0].value : null;
  } catch (_) { return null; }
}
async function writeSetting(db, key, value, by) {
  await db.query(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, value, by || null]);
}
function parseJson(s, fallback) { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : fallback; } catch (_) { return fallback; } }
function bool(v) {
  if (v === true || v === false) return v;
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (['yes', 'y', 'true', '1'].includes(s)) return true;
  if (['no', 'n', 'false', '0'].includes(s)) return false;
  return null;
}
function clip(v, n) { return v == null ? null : String(v).trim().slice(0, n) || null; }
function isWorkday(ymd) { return ER.isoDow(ymd) <= 5; }
function nextWorkday(ymd) { let d = ER.addDays(ymd, 1); while (!isWorkday(d)) d = ER.addDays(d, 1); return d; }
function prevWorkday(ymd) { let d = ER.addDays(ymd, -1); while (!isWorkday(d)) d = ER.addDays(d, -1); return d; }
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function dowName(ymd) { return DOW[ER.isoDow(ymd) - 1]; }
function shortDay(ymd, today) {
  if (!ymd) return 'not known';
  const gap = ER.daysBetweenYmd(today, ymd);
  if (gap === 0) return 'today';
  if (gap === 1) return 'tomorrow';
  if (gap > 1 && gap < 7) return dowName(ymd);
  return `${dowName(ymd)} ${Number(ymd.slice(8))}/${Number(ymd.slice(5, 7))}`;
}

/** A date James passed: ISO first, then UK day/month/year, then a few plain words. Null when it cannot be read. */
function parseDate(v, today) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (!s) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/.exec(s);
  if (m) return valid(+m[3] < 100 ? (+m[3] > 30 ? 1900 + +m[3] : 2000 + +m[3]) : +m[3], +m[2], +m[1]);
  if (!today) return null;
  if (s === 'today') return today;
  if (s === 'tomorrow') return ER.addDays(today, 1);
  if (s === 'yesterday') return ER.addDays(today, -1);
  const names = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const i = names.findIndex(n => s.replace(/^(on|next|this)\s+/, '').startsWith(n.slice(0, 3)));
  if (i >= 0) { let d = ER.addDays(today, 1); while (ER.isoDow(d) !== i + 1) d = ER.addDays(d, 1); return d; }
  return null;
  function valid(y, mo, d) {
    if (!(y > 1900 && y < 2200 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
    const out = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const chk = new Date(out + 'T00:00:00Z');
    return chk.getUTCDate() === d ? out : null;
  }
}

// ── the rules ───────────────────────────────────────────────────────────────────────────────────
/**
 * Everything the "Being off sick" page, the Roost editor and James's prompt need, in one object.
 * Call-by times and the self-certify limit come from employment_rules; the rest from settings.sickness_line.
 */
async function getRules(db) {
  const cfg = Object.assign({}, DEFAULTS, parseJson(await readSetting(db, 'sickness_line'), {}));
  const rules = await ruleSvc.loadRules(db, 'sickness');
  const dl = rules.get('sickness.report_deadline'), dc = rules.get('sickness.daily_contact'), sc = rules.get('sickness.self_cert_limit');
  const has = r => r && r.is_active !== false;
  const gaps = [];
  if (!has(dl)) gaps.push('There is no call-by rule in the handbook rules, so the default of 07:00 is shown. Set the time and tell staff.');
  const settingName = (await readSetting(db, 'nursery_name')) || (await readSetting(db, 'setting_name')) || 'the setting';
  const mainPhone = (await readSetting(db, 'nursery_phone')) || (await readSetting(db, 'invoice_nursery_phone')) || '';
  const out = {
    enabled: cfg.enabled !== false,
    setting_name: settingName,
    call_by: has(dl) && HM.test(String(dl.config.same_day || '')) ? dl.config.same_day : FALLBACK_RULES.same_day,
    call_by_prev_evening: has(dl) && HM.test(String(dl.config.prev_evening || '')) ? dl.config.prev_evening : FALLBACK_RULES.prev_evening,
    report_to: (has(dl) && dl.config.to) || FALLBACK_RULES.report_to,
    hour_before_shift: cfg.hour_before_shift !== false,
    daily_contact_by: has(dc) && HM.test(String(dc.config.by || '')) ? dc.config.by : FALLBACK_RULES.daily_contact_by,
    self_cert_days: (has(sc) && Number(sc.config.self_cert_days)) || FALLBACK_RULES.self_cert_days,
    dv_clear_hours: Number(cfg.dv_clear_hours) > 0 ? Number(cfg.dv_clear_hours) : DEFAULTS.dv_clear_hours,
    sickness_number: String(cfg.sickness_number || '').trim() || mainPhone,
    james_number: String(cfg.james_number || '').trim(),
    menu_option: String(cfg.menu_option || DEFAULTS.menu_option),
    rtw_auto_task: cfg.rtw_auto_task === true,
    sources: {
      call_by: has(dl) ? `${dl.source_kind === 'handbook' ? 'Staff handbook' : 'Set in Wren'}: ${dl.source_ref}` : 'Wren default (no handbook rule found)',
      self_cert: has(sc) ? `${sc.source_kind === 'handbook' ? 'Staff handbook' : 'Set in Wren'}: ${sc.source_ref}` : 'Wren default',
      dv: 'Set in Wren (Roost → Sickness line). The handbook rules hold no D&V rule.',
    },
    policy_gaps: gaps,
  };
  if (!out.sickness_number) out.policy_gaps.push('No phone number is set for the sickness line. Add it in Roost → Sickness line → Rules.');
  return out;
}

/** Manager edit. Times go back to employment_rules (the one copy); the rest to settings.sickness_line. */
async function saveRules(db, body, byStaffId) {
  const b = body || {};
  const errors = [];
  const time = (k, allowBlank) => {
    if (b[k] === undefined) return undefined;
    const v = String(b[k] || '').trim();
    if (!v && allowBlank) return '';
    if (!HM.test(v)) { errors.push(`${k} must be a time like 06:30`); return undefined; }
    return v;
  };
  const callBy = time('call_by'), prev = time('call_by_prev_evening', true), daily = time('daily_contact_by', true);
  let selfCert;
  if (b.self_cert_days !== undefined) {
    selfCert = Number(b.self_cert_days);
    if (!Number.isInteger(selfCert) || selfCert < 1 || selfCert > 28) errors.push('self_cert_days must be a whole number of days from 1 to 28');
  }
  let dv;
  if (b.dv_clear_hours !== undefined) {
    dv = Number(b.dv_clear_hours);
    if (!Number.isInteger(dv) || dv < 24 || dv > 168) errors.push('dv_clear_hours must be a whole number of hours from 24 to 168');
  }
  if (errors.length) { const e = new Error(errors.join('. ')); e.status = 400; throw e; }

  const upsertRule = async (key, title, patch) => {
    const { rowCount } = await db.query(
      `UPDATE employment_rules SET config = config || $2::jsonb, updated_by = $3, updated_at = now() WHERE rule_key = $1`,
      [key, JSON.stringify(patch), byStaffId || null]);
    if (!rowCount) {
      await db.query(
        `INSERT INTO employment_rules (rule_key, title, domain, source_kind, source_ref, enforcement, config, updated_by)
         VALUES ($1, $2, 'sickness', 'setting', 'Set in Wren (Sickness line rules)', 'warn', $3::jsonb, $4)
         ON CONFLICT (rule_key) DO NOTHING`,
        [key, title, JSON.stringify(Object.assign({ applies_to: ['sick'] }, patch)), byStaffId || null]);
    }
  };
  const dlPatch = {};
  if (callBy !== undefined) dlPatch.same_day = callBy;
  if (prev !== undefined) dlPatch.prev_evening = prev;
  if (b.report_to !== undefined && clip(b.report_to, 80)) dlPatch.to = clip(b.report_to, 80);
  if (Object.keys(dlPatch).length) await upsertRule('sickness.report_deadline', 'Reporting sickness', dlPatch);
  if (daily !== undefined) await upsertRule('sickness.daily_contact', 'Keeping in touch while off sick', { by: daily });
  if (selfCert !== undefined) await upsertRule('sickness.self_cert_limit', 'Self-certification and fit notes', { self_cert_days: selfCert });

  const cfg = Object.assign({}, DEFAULTS, parseJson(await readSetting(db, 'sickness_line'), {}));
  if (b.enabled !== undefined) cfg.enabled = b.enabled === true;
  if (b.hour_before_shift !== undefined) cfg.hour_before_shift = b.hour_before_shift === true;
  if (dv !== undefined) cfg.dv_clear_hours = dv;
  if (b.sickness_number !== undefined) cfg.sickness_number = clip(b.sickness_number, 30) || '';
  if (b.james_number !== undefined) cfg.james_number = clip(b.james_number, 30) || '';
  if (b.menu_option !== undefined) cfg.menu_option = clip(b.menu_option, 60) || DEFAULTS.menu_option;
  if (b.rtw_auto_task !== undefined) cfg.rtw_auto_task = b.rtw_auto_task === true;
  await writeSetting(db, 'sickness_line', JSON.stringify(cfg), byStaffId);
  return getRules(db);
}

// ── who is calling ──────────────────────────────────────────────────────────────────────────────
function digits10(n) { const d = String(n || '').replace(/\D/g, ''); return d.length >= 9 ? d.slice(-10) : ''; }

function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
/** A spoken name is a transcription, so it is matched loosely, and only ever alongside a second fact. */
function nameLooselyMatches(spoken, staff) {
  const said = String(spoken || '').toLowerCase().split(/[^a-z'’-]+/i).map(norm).filter(t => t.length >= 2);
  const have = [staff.first_name, staff.preferred_name, staff.last_name].map(norm).filter(t => t.length >= 2);
  if (!said.length || !have.length) return false;
  return said.some(t => have.some(h => lev(t, h) <= (Math.min(t.length, h.length) <= 4 ? 1 : 2)));
}

/**
 * @returns {{staff_id:number|null, by:string|null}} — nothing else. No reason is given for a miss.
 */
async function identify(db, { from, name, date_of_birth, payroll_last3 }, today) {
  const { rows: staff } = await db.query(
    `SELECT id, first_name, preferred_name, last_name, phone, date_of_birth::text AS dob, payroll_reference
       FROM staff WHERE is_active = true AND COALESCE(terminated, false) = false`);
  const num = digits10(from);
  if (num) {
    const hits = staff.filter(s => digits10(s.phone) === num);
    if (hits.length === 1) return { staff_id: hits[0].id, by: 'phone' };
  }
  if (!clip(name, 80)) return { staff_id: null, by: null };
  const dob = parseDate(date_of_birth, today);
  if (dob) {
    const hits = staff.filter(s => s.dob === dob && nameLooselyMatches(name, s));
    if (hits.length === 1) return { staff_id: hits[0].id, by: 'dob' };
  }
  const p3 = String(payroll_last3 || '').replace(/\D/g, '');
  if (p3.length === 3) {
    const hits = staff.filter(s => {
      const ref = String(s.payroll_reference || '').replace(/\D/g, '');
      return ref.length >= 3 && ref.slice(-3) === p3 && nameLooselyMatches(name, s);
    });
    if (hits.length === 1) return { staff_id: hits[0].id, by: 'payroll' };
  }
  return { staff_id: null, by: null };
}

// ── the call-by time ────────────────────────────────────────────────────────────────────────────
async function shiftsOn(db, staffId, ymd) {
  try {
    const { rows } = await db.query(
      `SELECT to_char(rs.planned_start, 'HH24:MI') AS start, to_char(rs.planned_end, 'HH24:MI') AS "end",
              rs.room_id, r.name AS room
         FROM rota_shifts rs LEFT JOIN rooms r ON r.id = rs.room_id
        WHERE rs.staff_id = $1 AND rs.shift_date = $2::date AND rs.planned_start IS NOT NULL
          AND COALESCE(rs.is_open, false) = false AND COALESCE(rs.is_meeting, false) = false
        ORDER BY rs.planned_start`, [staffId, ymd]);
    if (rows.length) return rows.map(r => Object.assign(r, { source: 'rota' }));
  } catch (_) { /* no rota tables in this setting */ }
  try {
    const { rows } = await db.query(
      `SELECT to_char(shift_start, 'HH24:MI') AS start, to_char(shift_end, 'HH24:MI') AS "end", NULL::int AS room_id, room
         FROM staff_work_patterns
        WHERE staff_id = $1 AND day_of_week = $2 AND COALESCE(is_off, false) = false AND shift_start IS NOT NULL
          AND (effective_from IS NULL OR effective_from <= $3::date) AND (effective_to IS NULL OR effective_to >= $3::date)
        ORDER BY effective_from DESC NULLS LAST LIMIT 1`, [staffId, ER.isoDow(ymd) - 1, ymd]);
    return rows.map(r => Object.assign(r, { source: 'pattern' }));
  } catch (_) { return []; }
}

/**
 * The deadline that applied, and whether the call beat it. RECORDED, NOT JUDGED: this returns facts, and
 * the wording everywhere it is shown is "after the call-by time", never "late without good reason".
 */
function callByVerdict(rules, shifts, firstDay, reportedAt) {
  let deadline = ER.londonInstant(firstDay, rules.call_by), basis = 'rule';
  if (rules.hour_before_shift && shifts && shifts.length && HM.test(shifts[0].start || '')) {
    const hourBefore = new Date(ER.londonInstant(firstDay, shifts[0].start).getTime() - 3600000);
    if (hourBefore.getTime() < deadline.getTime()) { deadline = hourBefore; basis = 'shift'; }
  }
  const late = reportedAt.getTime() > deadline.getTime();
  return { call_by: deadline, basis, is_late: late, minutes_late: late ? Math.round((reportedAt.getTime() - deadline.getTime()) / 60000) : 0 };
}

// ── cover: the rota gap and the ratio ───────────────────────────────────────────────────────────
async function coverFor(db, staffId, ymd, shifts) {
  const gap = (shifts || []).map(s => ({ start: s.start, end: s.end, room_id: s.room_id || null, room: s.room || null, source: s.source }));
  let ratio = { state: 'unknown' };
  try {
    const c = await require('../services/ratio-engine').checkDate(db, ymd, staffId);
    ratio = {
      state: c.weekend || c.booked.total === 0 ? 'ok' : c.available < c.required ? 'short' : c.available < c.need ? 'no_spare' : 'ok',
      available: c.available, required: c.required, need: c.need, booked: c.booked.total, source: c.booked.source || null,
    };
  } catch (e) { ratio = { state: 'unknown', error: 'ratio engine did not answer' }; }
  return { gap, ratio };
}
function coverLine(cover) {
  const gap = cover.gap.length
    ? 'Rota gap ' + cover.gap.map(g => `${g.start}–${g.end}${g.room ? ' in ' + g.room : ''}`).join(', ')
    : 'No shift on the rota for that day';
  const ratio = { ok: 'ratio OK', no_spare: 'ratio OK but no spare', short: 'ratio SHORT', unknown: 'ratio not checked' }[cover.ratio.state];
  return `${gap}, ${ratio}.`;
}

// ── telling the manager on duty ─────────────────────────────────────────────────────────────────
async function managerOnDuty(db, ymd, notStaffId) {
  try {
    const { rows } = await db.query(
      `SELECT s.id FROM rota_shifts rs JOIN staff s ON s.id = rs.staff_id
        WHERE rs.shift_date = $1::date AND COALESCE(rs.is_absent, false) = false AND s.is_active = true
          AND s.role = ANY($2::text[]) AND s.id <> $3
        ORDER BY rs.planned_start NULLS LAST, s.id LIMIT 1`, [ymd, MANAGER_ROLES, notStaffId || 0]);
    if (rows[0]) return rows[0].id;
  } catch (_) { /* no rota */ }
  const named = Number(await readSetting(db, 'call_notify_staff_id'));
  if (named && named !== notStaffId) return named;
  const { rows } = await db.query(
    `SELECT id FROM staff WHERE is_active = true AND role = ANY($1::text[]) AND id <> $2 ORDER BY (role = 'manager') DESC, id LIMIT 1`,
    [MANAGER_ROLES, notStaffId || 0]);
  return rows[0] ? rows[0].id : null;
}

async function raiseTask(db, { title, description, owner, sourceRef, linkedTo, linkedId, due, priority }) {
  const { rows: had } = await db.query(
    `SELECT id FROM tasks WHERE source = 'sickness-line' AND source_ref = $1 AND status IN ('open','in_progress') LIMIT 1`, [sourceRef]);
  if (had[0]) return had[0].id;
  const { rows } = await db.query(
    `INSERT INTO tasks (title, description, status, priority, due_date, owner_staff_id, source, source_ref,
                        linked_to, linked_id, action_kind, area, category, tags)
     VALUES ($1, $2, 'open', $3, $4::date, $5, 'sickness-line', $6, $7, $8, 'do', 'Staff & HR', 'nursery', ARRAY['sickness-line'])
     RETURNING id`,
    [title.slice(0, 200), description.slice(0, 2000), priority || 'high', due, owner, sourceRef, linkedTo, linkedId]);
  return rows[0].id;
}

function tellManagers(title, body, reportId) {
  // The dispatcher fans out to every manager's bell (and their own push/quiet-hours choices). Staff are not
  // recipients. Fire-and-forget, as everywhere else: a notification problem must not lose the report.
  try {
    require('../services/notification-dispatcher').notify('staff_sick', 'all-managers', null, title, body,
      { priority: 'high', relatedTable: 'sickness_reports', relatedId: Number(reportId), link: '/sickness-line.html#report-' + reportId });
  } catch (e) { console.error('[sickness-line] notify failed:', e.message); }
}

async function timeline(db, staffId, ymd, kind, title, detail, sourceTable, sourceId, by) {
  try {
    await db.query(
      `INSERT INTO staff_timeline (staff_id, happened_on, kind, title, detail, source_table, source_id, created_by)
       VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (kind, source_table, source_id) WHERE source_id IS NOT NULL
       DO UPDATE SET title = EXCLUDED.title, detail = EXCLUDED.detail, happened_on = EXCLUDED.happened_on`,
      [staffId, ymd, kind, title, detail, sourceTable, sourceId, by || null]);
  } catch (e) { console.error('[sickness-line] timeline write failed:', e.message); }
}

// ── the transcript, from whatever Vapi sent with the tool call ──────────────────────────────────
function transcriptFromBody(body) {
  const msg = (body && body.message) || {};
  const art = msg.artifact || {};
  if (typeof art.transcript === 'string' && art.transcript.trim()) return art.transcript.trim();
  const list = art.messages || msg.messages || art.messagesOpenAIFormatted || msg.messagesOpenAIFormatted || [];
  if (!Array.isArray(list)) return null;
  const lines = [];
  for (const m of list) {
    const role = String(m.role || '').toLowerCase();
    const text = m.message || m.content || m.transcript;
    if (!text || typeof text !== 'string') continue;
    if (role === 'user') lines.push('Caller: ' + text.trim());
    else if (role === 'bot' || role === 'assistant') lines.push('James: ' + text.trim());
  }
  return lines.length ? lines.join('\n') : null;
}

// ── b703: the rota, and a work-related absence or injury ─────────────────────────────────────────
/** Something that follows a logged call must never lose the call. Errors carry a message, nothing else. */
async function hook(what, fn) {
  try { return await fn(); } catch (e) { console.error(`[sickness-line] ${what} failed:`, e.message); return null; }
}

/** Their shifts for the days they are off are marked away (so they are not counted in a ratio). The ids are
 *  kept, so only what THIS report marked is ever put back. */
async function markRota(db, reportId, staffId, from, to) {
  const { rows } = await db.query(
    `UPDATE rota_shifts SET is_absent = true
      WHERE staff_id = $1 AND shift_date BETWEEN $2::date AND $3::date AND COALESCE(is_absent, false) = false
        AND COALESCE(is_open, false) = false AND COALESCE(is_meeting, false) = false
      RETURNING id`, [staffId, from, to]);
  if (rows.length) {
    await db.query(`UPDATE sickness_reports SET rota_marked = rota_marked || $2::jsonb WHERE id = $1`, [reportId, JSON.stringify(rows.map(r => r.id))]);
  }
  return rows.length;
}
/** They are back sooner than the rota was told: put back the shifts a report marked, from that day on. */
async function unmarkRota(db, absenceId, from) {
  const { rowCount } = await db.query(
    `UPDATE rota_shifts rs SET is_absent = false
       FROM sickness_reports r, jsonb_array_elements_text(r.rota_marked) m(id)
      WHERE r.absence_request_id = $1 AND rs.id = m.id::int AND rs.staff_id = r.staff_id AND rs.shift_date >= $2::date`, [absenceId, from]);
  return rowCount;
}

async function raiseWorkTask(db, row, today) {
  if (row.work_task_id) return row.work_task_id;
  let owner = Number(await readSetting(db, 'sickness_riddor_owner_id')) || null;
  if (!owner) {
    const { rows } = await db.query(`SELECT id FROM staff WHERE is_active = true AND role = 'manager' ORDER BY id LIMIT 1`);
    owner = rows[0] ? rows[0].id : null;
  }
  if (owner === row.staff_id) owner = await managerOnDuty(db, today, row.staff_id);
  const title = `Accident follow-up and RIDDOR check: staff #${row.staff_id} (sickness line report #${row.id})`;
  const taskId = await raiseTask(db, {
    title,
    description: `On the sickness line they said it is ${row.work_injury ? 'an injury that happened at work' : 'connected with work'}. Check there is an accident record, and decide whether it has to be reported under RIDDOR (${SCRIPT.SOURCES.find(x => /riddor/.test(x.url)).url}). What they said is in Roost → Sickness line, report #${row.id}.`,
    owner, sourceRef: 'work:' + row.id, linkedTo: 'sickness_report', linkedId: Number(row.id), due: today, priority: 'high',
  });
  await db.query('UPDATE sickness_reports SET work_task_id = $2 WHERE id = $1', [row.id, taskId]);
  try {
    if (owner) require('../services/notification-dispatcher').notify('staff_sick', 'staff', owner, title,
      'A sickness line call needs an accident record and RIDDOR check. Open Roost → Sickness line.', { priority: 'high', link: '/sickness-line.html#report-' + row.id, skipDedup: true });
  } catch (e) { console.error('[sickness-line] work notify failed:', e.message); }
  return taskId;
}

/** Every manager look at somebody's sickness information is written down. */
async function logView(db, viewerId, staffId, what, recordId) {
  await db.query('INSERT INTO sickness_access_log (viewer_id, staff_id, what, record_id) VALUES ($1, $2, $3, $4)', [viewerId, staffId || null, what, recordId || null]);
}

// ── the tool call ───────────────────────────────────────────────────────────────────────────────
const SAY = {
  off: 'The staff sickness line is not switched on. Take a message for the manager in the usual way.',
  known: 'This caller is a member of staff. Do NOT say their name or any detail about them. Ask the sickness questions one at a time, then call this tool again with step "report".',
  need_check: 'The number is not one we hold. Ask for their full name, and EITHER their date of birth OR the last three digits of their payroll number. Then call this tool again with step "check". Do not say why you are asking beyond "so I can log this against the right person".',
  not_verified: 'I could not match those details. Do NOT say what did or did not match, and do not confirm that anyone works here. Say a manager will ring them back shortly, ask for the best number to ring, then call this tool with step "report" so the message is logged.',
  unverified_logged: 'Logged as a message for the manager. Tell them a manager will ring them back as soon as possible. Do not confirm or deny anything else. End the call kindly.',
  error: 'The office system did not answer. Tell them you have noted it and a manager will ring them back, and take their name and number as an ordinary message.',
};

async function reportRow(db, callId, from) {
  if (callId) {
    const { rows } = await db.query('SELECT * FROM sickness_reports WHERE vapi_call_id = $1', [callId]);
    if (rows[0]) return rows[0];
  }
  const { rows } = await db.query(
    `INSERT INTO sickness_reports (vapi_call_id, caller_number, channel) VALUES ($1, $2, 'james')
     ON CONFLICT (vapi_call_id) WHERE vapi_call_id IS NOT NULL DO UPDATE SET updated_at = now()
     RETURNING *`, [callId || null, clip(from, 40)]);
  return rows[0];
}

/**
 * One call to POST /api/vapi-actions/staff-sickness.
 * @param {object} p  { args, callId, from, body, now }
 * @returns {{decision:string, say:string, report_id?:number, staff_identified?:boolean}}
 */
async function handleToolCall(db, p) {
  const now = p.now instanceof Date ? p.now : new Date();
  const today = ER.londonParts(now).ymd;
  const args = p.args || {};
  const rules = await getRules(db);
  if (!rules.enabled) return { decision: 'off', say: SAY.off };

  const step = String(args.step || 'report').toLowerCase() === 'check' ? 'check' : 'report';
  let row = await reportRow(db, p.callId, p.from);
  if (row.status === 'closed' || row.status === 'cancelled') return { decision: 'logged', say: logSay(rules, row), report_id: Number(row.id) };

  // Who is it? Phone first; then the name-and-one-fact check, at most twice per call.
  if (!row.staff_id) {
    const offered = clip(args.name || args.caller_name, 80) && (args.date_of_birth || args.dob || args.payroll_last3 || args.payroll_last_three);
    const tried = row.check_attempts + (offered ? 1 : 0);
    const who = await identify(db, {
      from: p.from || args.caller_number, name: args.name || args.caller_name,
      date_of_birth: args.date_of_birth || args.dob, payroll_last3: args.payroll_last3 || args.payroll_last_three,
    }, today);
    const { rows } = await db.query(
      `UPDATE sickness_reports SET staff_id = $2, identified_by = $3, check_attempts = $4, updated_at = now() WHERE id = $1 RETURNING *`,
      [row.id, who.staff_id, who.by, tried]);
    row = rows[0];
  }

  if (step === 'check') {
    if (row.staff_id) return { decision: row.identified_by === 'phone' ? 'known' : 'verified', say: SAY.known, report_id: Number(row.id), staff_identified: true };
    if (row.check_attempts >= 2) return { decision: 'not_verified', say: SAY.not_verified, report_id: Number(row.id), staff_identified: false };
    return { decision: 'need_check', say: SAY.need_check, report_id: Number(row.id), staff_identified: false };
  }

  // ── step "report" ──────────────────────────────────────────────────────────────────────────
  const transcript = transcriptFromBody(p.body);
  const answers = {
    category: CATEGORIES.includes(String(args.category || '').toLowerCase()) ? String(args.category).toLowerCase() : (args.category ? 'other' : null),
    what_wrong: clip(args.what_wrong || args.reason, 1000),
    started_on: parseDate(args.started_on || args.started, today),
    first_day_off: parseDate(args.first_day_off, today),
    expected_back: parseDate(args.expected_back, today),
    expected_back_words: clip(args.expected_back_words || (parseDate(args.expected_back, today) ? null : args.expected_back), 120),
    is_dv: bool(args.is_dv != null ? args.is_dv : args.dv),
    is_infectious: bool(args.is_infectious != null ? args.is_infectious : args.infectious),
    seen_doctor: bool(args.seen_doctor),
    work_related: bool(args.work_related),
    cover_needs: clip(args.cover_needs || args.cover, 1000),
    callback_number: clip(args.callback_number, 40),
    shift_words: clip(args.shift_words || args.shift, 200),
    declined: bool(args.declined_to_say) === true || String(args.category || '').toLowerCase() === 'prefer_not_to_say',
    work_injury: bool(args.work_injury),
  };
  // "I'd rather not say" is accepted, and is recorded as exactly that: no words about the illness are kept.
  if (answers.declined) { answers.category = 'prefer_not_to_say'; answers.what_wrong = null; }
  // Never keep the identity-check answers: a date of birth and a payroll fragment are not part of the report.
  const kept = Object.assign({}, args); ['date_of_birth', 'dob', 'payroll_last3', 'payroll_last_three'].forEach(k => delete kept[k]);
  if (answers.declined) ['what_wrong', 'reason', 'category'].forEach(k => delete kept[k]);

  if (!row.staff_id) {
    const { rows } = await db.query(
      `UPDATE sickness_reports SET status = 'unverified', reported_at = $2, answers = $3::jsonb, what_wrong = $4,
              transcript = COALESCE($5, transcript), transcript_source = CASE WHEN $5::text IS NOT NULL THEN 'tool_call' ELSE transcript_source END,
              summary_status = 'none', updated_at = now()
        WHERE id = $1 RETURNING *`, [row.id, now, JSON.stringify(kept), answers.what_wrong, transcript]);
    row = rows[0];
    if (!row.task_id) {
      const owner = await managerOnDuty(db, today, null);
      const taskId = await raiseTask(db, {
        title: 'Sickness line: a caller could not be matched to a member of staff',
        description: `Somebody rang the sickness line and the check did not match. Nothing was logged as an absence. Ring them back: the number and the call are in Roost → Sickness line (report #${row.id}).`,
        owner, sourceRef: 'report:' + row.id, linkedTo: 'sickness_report', linkedId: Number(row.id), due: today, priority: 'high',
      });
      await db.query('UPDATE sickness_reports SET task_id = $2 WHERE id = $1', [row.id, taskId]);
      tellManagers('Sickness line: caller not matched', `A caller on the sickness line could not be matched to a member of staff. Nothing was logged as an absence. Ring them back (report #${row.id}).`, row.id);
      await hook('alert', () => require('./sickness-alerts').raise(db, row.id, { now }));
    }
    return { decision: 'unverified', say: SAY.unverified_logged, report_id: Number(row.id), staff_identified: false };
  }

  // First day off work: what James was told, else today — or the next working day for an evening or weekend call.
  const lp = ER.londonParts(now);
  let firstDay = answers.first_day_off && ER.daysBetweenYmd(today, answers.first_day_off) >= -1 ? answers.first_day_off : null;
  if (!firstDay) firstDay = (!isWorkday(today) || lp.hh >= 18) ? nextWorkday(today) : today;
  let lastDay = answers.expected_back && ER.daysBetweenYmd(firstDay, answers.expected_back) > 0 ? prevWorkday(answers.expected_back) : firstDay;
  if (ER.daysBetweenYmd(firstDay, lastDay) < 0) lastDay = firstDay;

  const shifts = await shiftsOn(db, row.staff_id, firstDay);
  const verdict = callByVerdict(rules, shifts, firstDay, now);
  const isDv = answers.is_dv === true;
  // D&V: clear for N hours. The earliest return is counted from the day of the call; a manager moves it on
  // if the symptoms carry on, because nobody on the phone knows when the last episode will be.
  const earliest = isDv ? ER.addDays(today, Math.ceil(rules.dv_clear_hours / 24)) : null;
  const cover = await coverFor(db, row.staff_id, firstDay, shifts);

  // One absence per illness: join an open sick absence that touches these dates, else make one.
  let absenceId = row.absence_request_id;
  if (!absenceId) {
    const { rows: open } = await db.query(
      `SELECT id FROM absence_requests
        WHERE staff_id = $1 AND COALESCE(request_type, absence_type) = 'sick' AND status IN ('pending','approved')
          AND start_date <= $3::date AND end_date >= ($2::date - 3)
        ORDER BY start_date DESC LIMIT 1`, [row.staff_id, firstDay, lastDay]);
    if (open[0]) {
      absenceId = open[0].id;
      await db.query(
        `UPDATE absence_requests SET end_date = GREATEST(end_date, $2::date),
                days_count = (SELECT count(*) FROM generate_series(start_date, GREATEST(end_date, $2::date), interval '1 day') d WHERE extract(isodow FROM d) < 6)
          WHERE id = $1`, [absenceId, lastDay]);
    } else {
      const { rows: ins } = await db.query(
        `INSERT INTO absence_requests (staff_id, start_date, end_date, request_type, absence_type, days_count, notes, status,
                                       auto_approved, ai_decision_reason, created_via, reported_at, reported_channel, report_timeliness, report_note)
         VALUES ($1, $2::date, $3::date, 'sick', 'sick', $4, $5, 'pending', false,
                 'Reported by phone on the sickness line. Sickness always needs a manager to confirm it.',
                 'james', $6, 'james', $7, $8)
         RETURNING id`,
        [row.staff_id, firstDay, lastDay, ER.workingDaysIn(firstDay, lastDay),
         'Reported on the sickness line.', now, verdict.is_late ? 'late' : 'on_time',
         `Sickness line report #${row.id}.`]);
      absenceId = ins[0].id;
    }
  }

  const { rows: upd } = await db.query(
    `UPDATE sickness_reports SET
        status = 'reported', absence_request_id = $2, reported_at = $3, call_by = $4, call_by_basis = $5,
        is_late = $6, minutes_late = $7, category = $8, what_wrong = $9, started_on = $10::date,
        expected_back = $11::date, expected_back_words = $12, is_dv = $13, is_infectious = $14, seen_doctor = $15,
        work_related = $16, cover_needs = $17, earliest_return = $18::date, answers = $19::jsonb,
        transcript = COALESCE($20, transcript),
        transcript_source = CASE WHEN $20::text IS NOT NULL THEN 'tool_call' ELSE transcript_source END,
        summary_status = 'pending', rota_gap = $21::jsonb, ratio = $22::jsonb, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [row.id, absenceId, now, verdict.call_by, verdict.basis, verdict.is_late, verdict.minutes_late,
     answers.category, answers.what_wrong, answers.started_on, answers.expected_back, answers.expected_back_words,
     answers.is_dv, answers.is_infectious, answers.seen_doctor, answers.work_related, answers.cover_needs,
     earliest, JSON.stringify(kept), transcript, JSON.stringify(cover.gap), JSON.stringify(cover.ratio)]);
  const firstTime = !row.task_id;
  row = upd[0];

  // b703: what the script added, and the absence on the rota.
  const { rows: more } = await db.query(
    `UPDATE sickness_reports SET shift_words = COALESCE($2, shift_words), illness_declined = $3, work_injury = $4,
            script_version = $5, updated_at = now() WHERE id = $1 RETURNING *`,
    [row.id, answers.shift_words, answers.declined, answers.work_injury, SCRIPT.VERSION]);
  row = more[0];
  await hook('rota', () => markRota(db, row.id, row.staff_id, firstDay, lastDay));
  if (answers.work_injury === true || answers.work_related === true) await hook('work follow-up', () => raiseWorkTask(db, row, today));

  if (firstTime) {
    const back = answers.expected_back ? shortDay(answers.expected_back, today) : 'not known';
    const title = `Staff #${row.staff_id} off sick ${shortDay(firstDay, today)}, expected back ${back}`;
    const line = coverLine(cover);
    const extra = [
      verdict.is_late ? `Rang at ${lp.hm}, after the call-by time (${ER.londonParts(verdict.call_by).hm}).` : null,
      answers.cover_needs ? 'They said something needs covering: see the report.' : null,
      'The absence is waiting for you to confirm it.',
    ].filter(Boolean).join(' ');
    const owner = await managerOnDuty(db, today, row.staff_id);
    const taskId = await raiseTask(db, {
      title, description: `${line} ${extra} Open Roost → Sickness line (report #${row.id}).`,
      owner, sourceRef: 'report:' + row.id, linkedTo: 'sickness_report', linkedId: Number(row.id), due: today, priority: 'high',
    });
    await db.query('UPDATE sickness_reports SET task_id = $2 WHERE id = $1', [row.id, taskId]);
    row.task_id = taskId;
    tellManagers(title, `${line} ${extra}`, row.id);
    await hook('alert', () => require('./sickness-alerts').raise(db, row.id, { now }));
    // The cover suggestion is worked out after James has his answer.
    setImmediate(() => { hook('cover', () => require('./sickness-cover').suggest(db, row.id, firstDay, { now })); });
    await timeline(db, row.staff_id, firstDay, 'sickness_reported', 'Rang the sickness line',
      `Call logged at ${lp.hm} on ${today}${verdict.is_late ? ', after the call-by time' : ', before the call-by time'}. ` +
      `First day off ${firstDay}; expected back ${answers.expected_back || 'not known'}.`, 'sickness_reports', Number(row.id), null);
  }

  // The write-up runs after James has his answer: a caller never waits on the model.
  setImmediate(() => { summarise(db, row.id).catch(e => console.error('[sickness-line] summary failed:', e.message)); });

  return { decision: 'logged', say: logSay(rules, row), report_id: Number(row.id), staff_identified: true,
           late: verdict.is_late, dv: isDv };
}

/** What James says once it is logged: the setting's rules, and nothing about the caller. */
function logSay(rules, row) {
  const parts = ['Logged, and the manager on duty has been told. Tell them that, and do not repeat any of their details back.'];
  if (row && row.is_dv) parts.push(`Because it is sickness or diarrhoea, remind them they must be clear of symptoms for ${rules.dv_clear_hours} hours before they come back.`);
  // b703: the self-certificate rule, ringing again each day, and thanks — said on every call, word for word.
  parts.push(`Then say, word for word: "${SCRIPT.closingWords(rules).join(' ')}"`);
  parts.push('End the call kindly.');
  return parts.join(' ');
}

// ── the write-up: LOCAL MODEL ONLY ──────────────────────────────────────────────────────────────
/** Where a summary would be sent. Throws if it is not a machine on our own network. No request is made. */
function localModelTarget() {
  const sm = require('./sovereign-model');
  return { host: sm.assertLocalHost(sm.OLLAMA), model: sm.MODEL };
}

function summaryPrompt(r, settingName) {
  const yn = v => v === true ? 'yes' : v === false ? 'no' : 'not said';
  return [
    `A member of staff at ${settingName} has rung the sickness line. Write a short, factual record for their manager.`,
    'Use only what is below. Do not add advice, a diagnosis, or anything that was not said. Do not include any person\'s name.',
    '',
    'What they told the call handler:',
    `- What is wrong: ${r.what_wrong || 'not said'} (category: ${r.category || 'not given'})`,
    `- When it started: ${r.started_on ? ER.ymd(r.started_on) : 'not said'}`,
    `- Expected back: ${r.expected_back ? ER.ymd(r.expected_back) : (r.expected_back_words || 'not known')}`,
    r.shift_words ? `- The shift they were due to work: ${r.shift_words}` : null,
    r.illness_declined ? '- They preferred not to say what the illness is. Do not guess.' : null,
    `- Sickness or diarrhoea: ${yn(r.is_dv)}; infectious: ${yn(r.is_infectious)}`,
    `- An injury that happened at work: ${yn(r.work_injury)}`,
    `- Seen a doctor: ${yn(r.seen_doctor)}; work-related: ${yn(r.work_related)}`,
    `- Anything the setting needs to cover: ${r.cover_needs || 'nothing mentioned'}`,
    r.transcript ? `\nTranscript of the call:\n${String(r.transcript).slice(0, 6000)}` : '',
    '',
    'Reply with one JSON object: {"summary": 2 to 4 plain sentences, "cover": an array of short things the manager needs to arrange today (empty if none), "follow_up": an array of short things to ask at the return-to-work conversation (empty if none)}.',
  ].filter(l => l !== null).join('\n');
}

async function summarise(db, reportId) {
  const { rows } = await db.query('SELECT * FROM sickness_reports WHERE id = $1', [reportId]);
  const r = rows[0];
  if (!r || !r.staff_id || r.status === 'unverified') return { ok: false, reason: 'nothing to summarise' };
  const sm = require('./sovereign-model');
  let target;
  try {
    target = localModelTarget();
    const settingName = (await readSetting(db, 'nursery_name')) || 'the setting';
    const res = await sm.generateJSON({ prompt: summaryPrompt(r, settingName), temperature: 0.1, numPredict: 500, timeoutMs: 120000, keepAlive: -1 });
    if (!res.ok || !res.value || !res.value.summary) throw new Error(res.error || 'the model returned no summary');
    const v = res.value;
    const list = a => Array.isArray(a) ? a.map(x => String(x).trim().slice(0, 200)).filter(Boolean).slice(0, 8) : [];
    const text = [String(v.summary).trim().slice(0, 1500),
      list(v.cover).length ? '\nTo cover today:\n' + list(v.cover).map(x => '- ' + x).join('\n') : '',
      list(v.follow_up).length ? '\nTo ask at the return-to-work conversation:\n' + list(v.follow_up).map(x => '- ' + x).join('\n') : '',
    ].join('');
    await db.query(
      `UPDATE sickness_reports SET summary = $2, summary_status = 'done', summary_model = $3, summary_host = $4,
              summary_error = NULL, summarised_at = now(), updated_at = now() WHERE id = $1`,
      [reportId, text, target.model, target.host]);
    return { ok: true, model: target.model, host: target.host };
  } catch (e) {
    // No fallback of any kind. A failed write-up stays failed until the local model answers.
    await db.query(
      `UPDATE sickness_reports SET summary_status = 'failed', summary_error = $2, summary_host = $3, summarised_at = now(), updated_at = now() WHERE id = $1`,
      [reportId, String(e.message).slice(0, 300), target ? target.host : null]).catch(() => {});
    return { ok: false, reason: e.message };
  }
}

/** The whole-call transcript arrives when the call ends: keep it and write the summary again from it. */
async function attachFinalTranscript(db, callId, transcript) {
  if (!callId || !transcript) return false;
  const { rows } = await db.query(
    `UPDATE sickness_reports SET transcript = $2, transcript_source = 'end_of_call',
            summary_status = CASE WHEN staff_id IS NOT NULL AND status <> 'unverified' THEN 'pending' ELSE summary_status END, updated_at = now()
      WHERE vapi_call_id = $1 RETURNING id, staff_id, status`, [callId, String(transcript).slice(0, 60000)]);
  if (!rows[0]) return false;
  if (rows[0].staff_id && rows[0].status !== 'unverified') {
    setImmediate(() => { summarise(db, rows[0].id).catch(e => console.error('[sickness-line] summary failed:', e.message)); });
  }
  return true;
}

/** Is this phone call a sickness-line call? Used to keep it off the general call board. */
async function reportForCall(db, callId) {
  if (!callId) return null;
  try {
    const { rows } = await db.query('SELECT id, task_id, staff_id, status FROM sickness_reports WHERE vapi_call_id = $1', [callId]);
    return rows[0] || null;
  } catch (_) { return null; }
}

// ── the pattern, for the return-to-work conversation ────────────────────────────────────────────
async function pattern(db, staffId, now) {
  const today = ER.londonParts(now || new Date()).ymd;
  const { calculateBradfordFactor } = require('../services/bradford-factor');
  const bf = await calculateBradfordFactor(db, staffId, new Date(today + 'T12:00:00Z'));
  const weekdays = { Mon: 0, Tue: 0, Wed: 0, Thu: 0, Fri: 0 };
  const firstDays = { Mon: 0, Tue: 0, Wed: 0, Thu: 0, Fri: 0 };
  for (const ep of bf.detail || []) {
    if (!ep.start) continue;
    if (firstDays[dowName(ep.start)] !== undefined) firstDays[dowName(ep.start)]++;
    for (const d of ER.eachDate(ep.start, ep.end || ep.start)) if (weekdays[dowName(d)] !== undefined) weekdays[dowName(d)]++;
  }
  return {
    window: bf.counted_from ? `the time since ${bf.counted_from.split('-').reverse().join('/')}` : 'the last 52 weeks', spells: bf.instances, days: bf.days_total, bradford: bf.score, bradford_band: bf.classification,
    weekdays, first_days: firstDays,
    note: 'Counts confirmed sickness only. A Bradford score is a prompt for a conversation, not a finding.',
  };
}

// ── closing an absence, and the return-to-work form ─────────────────────────────────────────────
async function ensureRtw(db, absenceId, now) {
  const today = ER.londonParts(now || new Date()).ymd;
  const { rows: ab } = await db.query(
    `SELECT id, staff_id, start_date::text AS start_date, end_date::text AS end_date, status FROM absence_requests WHERE id = $1`, [absenceId]);
  if (!ab[0] || !ab[0].staff_id) return null;
  const a = ab[0];
  let { rows: form } = await db.query('SELECT * FROM return_to_work_forms WHERE absence_request_id = $1', [absenceId]);
  if (!form[0]) {
    const snap = await pattern(db, a.staff_id, now).catch(() => ({}));
    ({ rows: form } = await db.query(
      `INSERT INTO return_to_work_forms (absence_request_id, staff_id, returned_on, pattern_snapshot)
       VALUES ($1, $2, $3::date, $4::jsonb)
       ON CONFLICT (absence_request_id) DO UPDATE SET updated_at = now() RETURNING *`,
      [absenceId, a.staff_id, nextWorkday(a.end_date), JSON.stringify(snap)]));
  }
  const f = form[0];
  if (f.manager_signed_at) return f;
  const owner = await managerOnDuty(db, today, a.staff_id);
  const taskId = await raiseTask(db, {
    title: `Return-to-work form: staff #${a.staff_id}, off ${a.start_date === a.end_date ? a.start_date : a.start_date + ' to ' + a.end_date}`,
    description: `The sickness absence has ended. Have the return-to-work conversation and fill in the form: Roost → Sickness line → Return to work (form #${f.id}). If they are still off, press "Still off" there instead.`,
    owner, sourceRef: 'rtw:' + absenceId, linkedTo: 'return_to_work_form', linkedId: Number(f.id), due: today, priority: 'medium',
  });
  if (Number(f.task_id) !== Number(taskId)) await db.query('UPDATE return_to_work_forms SET task_id = $2, updated_at = now() WHERE id = $1', [f.id, taskId]);
  f.task_id = taskId;
  return f;
}

/** A manager says "they are back" (or the end date has passed). Closes the reports and raises the form. */
async function closeAbsence(db, absenceId, opt) {
  const o = opt || {};
  const now = o.now || new Date();
  const today = ER.londonParts(now).ymd;
  const { rows: ab } = await db.query(
    `SELECT id, staff_id, start_date::text AS start_date, end_date::text AS end_date FROM absence_requests
      WHERE id = $1 AND COALESCE(request_type, absence_type) = 'sick'`, [absenceId]);
  if (!ab[0]) { const e = new Error('No such sickness absence'); e.status = 404; throw e; }
  const a = ab[0];
  let returned = o.returned_on && YMD.test(o.returned_on) ? o.returned_on : null;
  if (returned) {
    if (ER.daysBetweenYmd(a.start_date, returned) <= 0) { const e = new Error('The return date has to be after the first day off'); e.status = 400; throw e; }
    const last = prevWorkday(returned);
    await db.query(
      `UPDATE absence_requests SET end_date = $2::date, days_count = $3, return_to_work_date = $4::date WHERE id = $1`,
      [absenceId, last, ER.workingDaysIn(a.start_date, last), returned]);
    a.end_date = last;
    await hook('rota', () => unmarkRota(db, absenceId, returned));
  } else {
    returned = nextWorkday(a.end_date);
  }
  await db.query(
    `UPDATE sickness_reports SET status = 'closed', returned_on = $2::date, closed_at = now(), closed_by = $3, updated_at = now()
      WHERE absence_request_id = $1 AND status = 'reported'`, [absenceId, returned, o.by || null]);
  await hook('alert', () => require('./sickness-alerts').closeFor(db, absenceId));
  // The "off sick" Today rows are finished with.
  await db.query(
    `UPDATE tasks SET status = 'done', completed_at = now(), updated_at = now(), completion_note = 'Back at work'
      WHERE source = 'sickness-line' AND status IN ('open','in_progress')
        AND source_ref IN (SELECT 'report:' || id FROM sickness_reports WHERE absence_request_id = $1)`, [absenceId]);
  const days = ER.workingDaysIn(a.start_date, a.end_date);
  await timeline(db, a.staff_id, returned, 'sickness_closed', 'Back at work after sickness',
    `Off ${a.start_date} to ${a.end_date} (${days} working day${days === 1 ? '' : 's'}). Back ${returned}.`, 'absence_requests', Number(absenceId), o.by || null);
  const form = await ensureRtw(db, absenceId, now);
  if (form && !form.manager_signed_at) {
    await db.query('UPDATE return_to_work_forms SET returned_on = $2::date WHERE id = $1', [form.id, returned]);
    await hook('return to work', () => require('./sickness-rtw').onReturn(db, form.id, { now }));
  }
  return { absence_id: Number(absenceId), returned_on: returned, form_id: form ? Number(form.id) : null, task_id: form ? form.task_id : null, today };
}

/** "Still off": move the end date on, and take the return-to-work task away until it is due again. */
async function extendAbsence(db, absenceId, newEnd, by) {
  if (!YMD.test(String(newEnd || ''))) { const e = new Error('end_date must be YYYY-MM-DD'); e.status = 400; throw e; }
  const { rows: ab } = await db.query(
    `SELECT id, start_date::text AS start_date FROM absence_requests WHERE id = $1 AND COALESCE(request_type, absence_type) = 'sick'`, [absenceId]);
  if (!ab[0]) { const e = new Error('No such sickness absence'); e.status = 404; throw e; }
  if (ER.daysBetweenYmd(ab[0].start_date, newEnd) < 0) { const e = new Error('The last day off cannot be before the first'); e.status = 400; throw e; }
  await db.query(`UPDATE absence_requests SET end_date = $2::date, days_count = $3 WHERE id = $1`,
    [absenceId, newEnd, ER.workingDaysIn(ab[0].start_date, newEnd)]);
  await db.query(
    `UPDATE sickness_reports SET status = 'reported', returned_on = NULL, closed_at = NULL, closed_by = NULL, expected_back = $2::date, updated_at = now()
      WHERE absence_request_id = $1 AND status IN ('reported','closed')`, [absenceId, nextWorkday(newEnd)]);
  await db.query(
    `UPDATE tasks SET status = 'cancelled', updated_at = now(), completion_note = 'Still off: end date moved on'
      WHERE source = 'sickness-line' AND source_ref = $1 AND status IN ('open','in_progress')`, ['rtw:' + absenceId]);
  const { rows: reps } = await db.query(`SELECT id, staff_id FROM sickness_reports WHERE absence_request_id = $1 AND status = 'reported' ORDER BY id DESC LIMIT 1`, [absenceId]);
  if (reps[0]) {
    await hook('rota', () => markRota(db, reps[0].id, reps[0].staff_id, ab[0].start_date, newEnd));
    await hook('rota', () => unmarkRota(db, absenceId, ER.addDays(newEnd, 1)));
  }
  return { absence_id: Number(absenceId), end_date: newEnd, by: by || null };
}

/**
 * The 5-minute beat. (1) A sickness absence whose last day has passed gets its return-to-work task.
 * (2) A write-up the local model has not managed yet is tried again, at most every 30 minutes.
 */
async function sweep(db, now) {
  const out = { rtw_raised: 0, summaries: 0 };
  const rules = await getRules(db);
  if (!rules.enabled) return out;
  const today = ER.londonParts(now || new Date()).ymd;
  if (rules.rtw_auto_task) {
    const from = (await readSetting(db, 'sickness_line_rtw_from')) || today;
    const { rows } = await db.query(
      `SELECT ar.id FROM absence_requests ar
        WHERE COALESCE(ar.request_type, ar.absence_type) = 'sick' AND ar.status IN ('pending','approved')
          AND ar.end_date < $1::date AND ar.end_date >= ($1::date - 21) AND ar.created_at::date >= $2::date
          AND NOT EXISTS (SELECT 1 FROM return_to_work_forms f WHERE f.absence_request_id = ar.id)
        ORDER BY ar.id LIMIT 20`, [today, YMD.test(from) ? from : today]);
    for (const r of rows) {
      try { await closeAbsence(db, r.id, { now }); out.rtw_raised++; }
      catch (e) { console.error('[sickness-line] sweep close failed for absence', r.id, e.message); }
    }
  }
  const { rows: due } = await db.query(
    `SELECT id FROM sickness_reports
      WHERE staff_id IS NOT NULL AND status IN ('reported','closed') AND reported_at > now() - interval '3 days'
        AND (summary_status = 'pending' AND updated_at < now() - interval '2 minutes'
             OR summary_status = 'failed' AND summarised_at < now() - interval '30 minutes')
      ORDER BY id LIMIT 3`);
  for (const r of due) { const s = await summarise(db, r.id); if (s.ok) out.summaries++; }
  return out;
}

async function saveRtwForm(db, absenceId, body, manager) {
  const b = body || {};
  const f = await ensureRtw(db, absenceId);
  if (!f) { const e = new Error('No such absence'); e.status = 404; throw e; }
  if (f.manager_signed_at && !b.reopen) { const e = new Error('This form is signed. It cannot be changed.'); e.status = 409; throw e; }
  if (Number(f.staff_id) === Number(manager.id)) { const e = new Error('You cannot fill in your own return-to-work form. Another manager has to.'); e.status = 403; throw e; }
  const sign = b.sign === true;
  const fit = bool(b.fit_to_work), adj = bool(b.adjustments_needed);
  if (sign) {
    if (fit === null) { const e = new Error('Say whether they are fit to work before you sign.'); e.status = 400; throw e; }
    if (adj === true && !clip(b.adjustments, 2000)) { const e = new Error('Write down the adjustments before you sign.'); e.status = 400; throw e; }
  }
  const { rows: who } = await db.query(`SELECT first_name || ' ' || last_name AS name FROM staff WHERE id = $1`, [manager.id]);
  const { rows } = await db.query(
    `UPDATE return_to_work_forms SET
        returned_on = COALESCE($2::date, returned_on), fit_to_work = $3, fit_notes = $4, adjustments_needed = $5, adjustments = $6,
        pattern_notes = $7, interview_at = COALESCE($8::timestamptz, interview_at, CASE WHEN $9 THEN now() END),
        manager_id = $10, manager_signed_at = CASE WHEN $9 THEN now() ELSE manager_signed_at END,
        manager_signed_name = CASE WHEN $9 THEN $11 ELSE manager_signed_name END, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [f.id, YMD.test(String(b.returned_on || '')) ? b.returned_on : null, fit, clip(b.fit_notes, 2000), adj, clip(b.adjustments, 2000),
     clip(b.pattern_notes, 2000), b.interview_at || null, sign, manager.id, who[0] ? who[0].name : 'Manager']);
  const form = rows[0];
  if (sign) {
    // b318's columns, so its sickness-process board and the handbook check go green from the same form.
    await db.query(
      `UPDATE absence_requests SET rtw_form_at = COALESCE(rtw_form_at, now()), rtw_interview_at = COALESCE(rtw_interview_at, $2),
              return_to_work_date = COALESCE($3::date, return_to_work_date),
              return_to_work_notes = COALESCE(return_to_work_notes, $4) WHERE id = $1`,
      [absenceId, form.interview_at, form.returned_on, `Return-to-work form #${form.id} completed.`]);
    await db.query(
      `UPDATE tasks SET status = 'done', completed_at = now(), updated_at = now(), completion_note = 'Return-to-work form signed'
        WHERE source = 'sickness-line' AND source_ref IN ($1, $2) AND status IN ('open','in_progress')`, ['rtw:' + absenceId, 'interview:' + absenceId]);
    await timeline(db, form.staff_id, ER.ymd(form.returned_on) || ER.londonParts(new Date()).ymd, 'return_to_work',
      'Return-to-work conversation held', `Form #${form.id} signed by the manager. Waiting for the member of staff to sign.`,
      'return_to_work_forms', Number(form.id), manager.id);
  }
  return form;
}

async function staffSignRtw(db, formId, staffId, comment) {
  const { rows: f } = await db.query('SELECT * FROM return_to_work_forms WHERE id = $1', [formId]);
  if (!f[0] || Number(f[0].staff_id) !== Number(staffId)) { const e = new Error('Not found'); e.status = 404; throw e; }
  if (!f[0].manager_signed_at) { const e = new Error('Your manager has not finished this form yet.'); e.status = 409; throw e; }
  if (f[0].staff_signed_at) return f[0];
  const { rows: who } = await db.query(`SELECT first_name || ' ' || last_name AS name FROM staff WHERE id = $1`, [staffId]);
  const { rows } = await db.query(
    `UPDATE return_to_work_forms SET staff_signed_at = now(), staff_signed_name = $2, staff_comment = $3, updated_at = now() WHERE id = $1 RETURNING *`,
    [formId, who[0] ? who[0].name : 'Staff', clip(comment, 2000)]);
  await timeline(db, staffId, ER.ymd(rows[0].returned_on) || ER.londonParts(new Date()).ymd, 'return_to_work',
    'Return-to-work conversation held', `Form #${formId} signed by the manager and by the member of staff.`,
    'return_to_work_forms', Number(formId), staffId);
  return rows[0];
}

// ── James: the prompt section and the tool, as templates ────────────────────────────────────────
// b703: the words live in lib/sickness-script.js (one copy for the page, Vapi and Dograh).
function jamesPrompt(rules) { return SCRIPT.promptSection(rules, 'staffSickness'); }

function vapiTool(baseUrl) {
  return {
    type: 'function',
    async: false,
    server: { url: String(baseUrl || 'https://YOUR-ROOST-HOST').replace(/\/$/, '') + '/api/vapi-actions/staff-sickness', timeoutSeconds: 20, headers: { 'x-vapi-secret': '<the same value as the other Wren tools>' } },
    function: {
      name: 'staffSickness',
      description: 'Log a member of staff ringing in sick. Call with step "check" at the start of the call, and with step "report" once you have asked the sickness questions. Never read any detail back to the caller.',
      parameters: {
        type: 'object',
        properties: {
          step: { type: 'string', enum: ['check', 'report'], description: '"check" to find out whether the caller needs an identity check; "report" to log the sickness.' },
          name: { type: 'string', description: 'The caller\'s full name, only if you were told to ask for it.' },
          date_of_birth: { type: 'string', description: 'YYYY-MM-DD, only if you were told to ask and they chose to give it.' },
          payroll_last3: { type: 'string', description: 'The last three digits of their payroll number, only if you were told to ask and they chose to give it.' },
          category: { type: 'string', enum: CATEGORIES, description: 'Your best fit for what is wrong.' },
          what_wrong: { type: 'string', description: 'What they said is wrong, in their words, one or two sentences.' },
          started_on: { type: 'string', description: 'When it started, YYYY-MM-DD.' },
          first_day_off: { type: 'string', description: 'The first working day they will miss, YYYY-MM-DD. Leave out if it is today.' },
          expected_back: { type: 'string', description: 'The day they expect to be back at work, YYYY-MM-DD. Leave out if they do not know.' },
          expected_back_words: { type: 'string', description: 'What they said about coming back, if it was not a date (for example "after I see the doctor").' },
          is_dv: { type: 'boolean', description: 'True if it is sickness (vomiting) or diarrhoea.' },
          is_infectious: { type: 'boolean', description: 'True if they said it is catching.' },
          seen_doctor: { type: 'boolean' },
          work_related: { type: 'boolean' },
          cover_needs: { type: 'string', description: 'Anything the setting needs to know today (keys, a planned activity, a parent meeting). Never a child\'s name.' },
          ...SCRIPT.NEW_ARGS,
          callback_number: { type: 'string', description: 'Only if they could not be matched: the best number for a manager to ring.' },
        },
        required: ['step'],
      },
    },
  };
}

module.exports = {
  DEFAULTS, CATEGORIES, MANAGER_ROLES,
  getRules, saveRules, identify, nameLooselyMatches, parseDate, callByVerdict, shiftsOn, coverFor, coverLine,
  handleToolCall, transcriptFromBody, summarise, summaryPrompt, localModelTarget, attachFinalTranscript, reportForCall,
  pattern, ensureRtw, closeAbsence, extendAbsence, sweep, saveRtwForm, staffSignRtw,
  jamesPrompt, vapiTool, managerOnDuty,
  // b703
  readSetting, writeSetting, parseJson, clip, bool, raiseTask, timeline, hook, markRota, unmarkRota, raiseWorkTask, logView, shortDay,
};
