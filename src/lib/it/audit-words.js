'use strict';
// Wren IT: turning an audit row into plain words. Pure, no database. Nothing here ever returns a value from a record: names of changed
// fields only, never what they were changed to, because an IT screen is not the place to read a child's or a colleague's details.
const RULES = [   // first match wins; the same rule sorts the filter chips and the rows
  ['refused', /^denied$|refused/],
  ['failed', /^failed$/],   // task 1238: a save that did not go through
  ['support', /^it_support|^view_as/],
  ['views', /^(view|page_view|click|heartbeat|tour|open|read|search)$/],
  ['exports', /export|download|^print|csv|pdf_/],
  ['permissions', /(^|_)pin($|_)|permission|capabilit|totp|2fa|passkey|unlock|enrol|revoke|device|allowlist|it_access|role_change/],
  ['signins', /login|logout|log_in|sign_in|sign_out|session|remember/],
];
const KINDS = [
  { id: 'signins', label: 'Sign-ins' }, { id: 'changes', label: 'Changes' }, { id: 'exports', label: 'Exports' },
  { id: 'permissions', label: 'Permissions and keys' }, { id: 'support', label: 'Support and view-as' },
  { id: 'refused', label: 'Refused' }, { id: 'failed', label: 'Did not save' }, { id: 'views', label: 'Just looking' },
];
function kindOf(action) { const a = String(action || '').toLowerCase(); for (const [k, rx] of RULES) if (rx.test(a)) return k; return 'changes'; }

const AREAS = [
  ['safeguarding', 'Safeguarding', /safeguard|casework|concern|cp_|prevent/],
  ['children', 'Children and families', /child|observ|diary|incident|accident|medicin|sleep|(^|[-_])sen($|[-_])|attendance|register|phonic|framework|next[-_]?step|first[-_]?word|famil|parent|permission[-_]slip|allerg|illness|pupil|leaver|memory|photo|media|about[-_]?me|two[-_]?year|admission|enquir|waiting|waitlist|viewing|contact|consent|key[-_]?person|tracker|keepsake/],
  ['staff', 'Staff', /staff|(^|[-_])hr($|[-_])|leave|absence|rota|shift|supervis|payroll|wage|clock|cpd|training|appraisal|toil|recruit|induction|discipline|sickness|entitlement|handbook|inset|wellbeing|overtime|lateness/],
  ['money', 'Money', /financ|invoice|payment|funding|(^|[-_])fee|xero|bank|money|account|census|hmrc|occupancy|forecast/],
  ['messages', 'Messages and phone', /messag|comms|email|mail|newsletter|phone|notif|call|vapi|aria|sms|push|survey|intercom|voice/],
  ['building', 'Building and cameras', /camera|door|heating|building|alarm|gate|zigbee|tap|visitor|fire|evacuat|cctv|repair|room[-_]temp/],
  ['system', 'System and set-up', /setting|module|promote|backup|secur|device|it_|nav[-_]layout|permission|feature|auth|login|local[-_]model|assistant|workflow|automation|n8n|monitor|key|session|build|edition|appearance|wren_update|whats[-_]new|import|migration|audit|away[-_]mode|admin|cf[-_]access|totp|role|capab/],
  ['other', 'Everything else', /./],
];
function areaOf(entity) { const e = String(entity || '').toLowerCase(); for (const [id, , rx] of AREAS) if (rx.test(e)) return id; return 'other'; }
const areaLabel = id => (AREAS.find(a => a[0] === id) || AREAS[AREAS.length - 1])[1];

const VERB = { create: 'Added', update: 'Changed', delete: 'Deleted', view: 'Opened', page_view: 'Opened a page', click: 'Clicked', denied: 'Was refused', login: 'Signed in', logout: 'Signed out', session_end: 'Finished a session', remember_device: 'Told Wren to remember a device', export: 'Exported', download: 'Downloaded', set_pin: 'Set a PIN', parent_code_login: 'Signed in with an email code', view_as_start: 'Started viewing as someone else', view_as_end: 'Stopped viewing as someone else', it_support_sign_in: 'Outside IT support signed in', heartbeat: 'Was active', archive: 'Archived', approve: 'Approved', send: 'Sent' };
const words = s => String(s || '').replace(/[-_]+/g, ' ').trim();
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
function sentence(action, entity, meta) {
  const m = meta || {};
  if (action === 'login' && (m.success === false || m.success === 'false')) return 'Could not sign in: ' + (words(m.reason) || 'reason not kept');
  if (action === 'denied') return `Was refused: ${words(m.attempted) || 'open'} ${words(entity)}`;
  if (action === 'failed') return `Did not save: ${words(entity)} (${Number(m.status) >= 500 ? 'a fault in Wren' : 'not accepted'}, ${Number(m.status) || 'no code'})`;
  const v = VERB[action];
  if (!v) return cap(words(action)) + (entity ? `: ${words(entity)}` : '');
  return /^(Signed|Finished|Told|Outside|Started|Stopped|Was active|Set a PIN)/.test(v) ? v : `${v}: ${words(entity)}`;
}
const fieldNames = diff => { const d = diff && typeof diff === 'object' ? diff : {}; const k = Object.keys(d.new || d.old || d); return k.filter(x => /^[a-z0-9_]{1,60}$/i.test(x)).slice(0, 12); };
/** A browser and system in three words, from a user agent. */
function browser(ua) {
  const s = String(ua || ''); if (!s) return '';
  const os = /Android (\d+)/.exec(s) ? 'Android ' + /Android (\d+)/.exec(s)[1] : /iPhone OS (\d+)/.exec(s) ? 'iPhone, iOS ' + /iPhone OS (\d+)/.exec(s)[1] : /iPad/.test(s) ? 'iPad' : /Windows/.test(s) ? 'Windows' : /CrOS/.test(s) ? 'Chromebook' : /Mac OS X/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : '';
  const b = /Edg\/(\d+)/.exec(s) ? 'Edge ' + /Edg\/(\d+)/.exec(s)[1] : /Firefox\/(\d+)/.exec(s) ? 'Firefox ' + /Firefox\/(\d+)/.exec(s)[1] : /Chrome\/(\d+)/.exec(s) ? 'Chrome ' + /Chrome\/(\d+)/.exec(s)[1] : /Version\/(\d+).*Safari/.exec(s) ? 'Safari ' + /Version\/(\d+)/.exec(s)[1] : /node|curl|python|axios|undici/i.test(s) ? 'a program' : '';
  return [os, b].filter(Boolean).join(', ') || 'Unknown browser';
}
module.exports = { KINDS, AREAS: AREAS.map(([id, label]) => ({ id, label })), kindOf, areaOf, areaLabel, sentence, fieldNames, browser, words };
