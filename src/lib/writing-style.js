'use strict';
const REGISTERS = [['parents', 'Parents and families'], ['staff', 'Staff'], ['council', 'Council and funding'], ['suppliers', 'Suppliers and other organisations'], ['schools', 'Other schools and nurseries']];
const KEYS = REGISTERS.map((r) => r[0]);
const TEXT_FIELDS = [['greeting', 200], ['sign_off', 200], ['length', 400], ['warmth', 500], ['how_he_says_no', 600]];
const LIST_FIELDS = [['habits', 8, 250], ['phrases_used', 14, 100], ['phrases_avoided', 12, 100], ['snippets', 3, 400]];
const PERSONAL = /@(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|me|aol|btinternet|sky|msn|protonmail|proton)\.[\w.]+$/i;

/** Which register an address belongs to, without looking anyone up. */
function registerForAddress(email, { isStaff = false, isParent = false } = {}) {
  const a = String(email || '').trim().toLowerCase(), dom = a.split('@')[1] || '';
  if (isStaff || /(^|\.)example-nursery\.co\.uk$/.test(dom)) return 'staff';
  if (isParent) return 'parents';
  if (/\.gov\.uk$|ealing|egfl/.test(dom)) return 'council';
  if (/\.sch\.uk$|school|nurser|academy/.test(dom)) return 'schools';
  if (!dom || PERSONAL.test(a)) return 'parents';
  return 'suppliers';
}
async function registerFor(db, email) {
  const a = String(email || '').trim().toLowerCase();
  const has = async (sql) => { try { return (await db.query(sql, [a])).rows.length > 0; } catch (_) { return false; } };
  const isStaff = a ? await has('SELECT 1 FROM staff WHERE lower(email) = $1 LIMIT 1') : false;
  const isParent = a && !isStaff ? await has(`SELECT 1 FROM children WHERE $1 IN (lower(COALESCE(parent_1_email,'')), lower(COALESCE(parent_2_email,''))) LIMIT 1`) : false;
  return registerForAddress(a, { isStaff, isParent });
}

const clip = (v, n) => String(v == null ? '' : v).replace(/\s+\n/g, '\n').trim().slice(0, n);
const lines = (v, max, n) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((s) => clip(s, n)).filter(Boolean).slice(0, max);
/** Only the fields the page knows, at the sizes it allows. */
function shape(body) {
  const one = (r) => {
    const o = {};
    for (const [k, n] of TEXT_FIELDS) o[k] = clip(r && r[k], n);
    for (const [k, max, n] of LIST_FIELDS) o[k] = lines(r && r[k], max, n);
    if (r && r.samples != null) o.samples = Number(r.samples) || 0;
    if (r && r.stats) o.stats = r.stats;
    if (r && r.thin) o.thin = true;
    return o;
  };
  const registers = {};
  for (const k of KEYS) registers[k] = one((body && body.registers && body.registers[k]) || {});
  return { registers, general: one((body && body.general) || {}) };
}
/** The learner's document → the stored shape: greeting and sign-off come from what was counted. */
function fromLearned(doc) {
  const say = (list) => (list || []).filter((x) => x.share >= 8).slice(0, 3).map((x) => `${x.text} (${x.share}%)`).join('; ');
  const registers = {};
  for (const k of KEYS) { const r = (doc.registers || {})[k] || {}; registers[k] = Object.assign({}, r, { greeting: say(r.greetings), sign_off: say(r.signoffs) }); }
  return shape({ registers, general: doc.general || {} });
}

async function current(db) {
  const { rows: [r] } = await db.query('SELECT id, body, source, saved_by, saved_at FROM writing_style ORDER BY id DESC LIMIT 1');
  return r || null;
}
async function enabled(db) {
  const { rows: [s] } = await db.query(`SELECT value FROM settings WHERE key = 'writing_style_enabled'`);
  return !s || String(s.value).toLowerCase() !== 'false';
}
async function save(db, body, staffId, source = 'edited') {
  const { rows: [r] } = await db.query('INSERT INTO writing_style (body, source, saved_by) VALUES ($1::jsonb,$2,$3) RETURNING id, saved_at', [JSON.stringify(shape(body)), source, staffId || null]);
  return r;
}

const strip = (s) => String(s).replace(/\s*\(\d+%\)/g, '');
const usable = (r) => !!r && !!(r.length || r.warmth || (r.habits || []).length || (r.snippets || []).length);
/** The block itself, from a stored body. A thin register borrows the nearest one with something in it. */
function blockFrom(body, register) {
  const regs = (body && body.registers) || {};
  const order = [register, ...({ schools: ['suppliers', 'council'], council: ['suppliers'], suppliers: ['council'], staff: ['parents'], parents: ['staff'] }[register] || ['parents'])];
  const key = order.find((k) => usable(regs[k]));
  if (!key) return '';
  const r = regs[key], g = (body && body.general) || {};
  const uses = [...(r.phrases_used || [])].slice(0, 10), avoid = [...new Set([...(r.phrases_avoided || []), ...(g.phrases_avoided || [])])].slice(0, 12);
  const L = [
    `WRITE IT THE WAY OWNER WRITES (${(REGISTERS.find((x) => x[0] === register) || ['', register])[1].toLowerCase()}). This is about voice only. Every instruction above about facts, figures, names, safety, layout, length limits and sign-off still applies and wins over this.`,
    r.greeting && `Greeting he usually uses: ${strip(r.greeting)}. Put the real first name where it shows {name}, only if you were given it.`,
    r.sign_off && `Sign-off he usually uses: ${strip(r.sign_off)}.`,
    r.length && `Length: ${r.length}`,
    r.warmth && `Warmth: ${r.warmth}`,
    (r.habits || []).length && `Habits: ${r.habits.join('; ')}`,
    uses.length && `Phrases he does use (only where they fit): ${uses.join(' | ')}`,
    avoid.length && `Phrases he does not use: ${avoid.join(' | ')}`,
    r.how_he_says_no && !/^not seen/i.test(r.how_he_says_no) && `If the answer is no or disappointing: ${r.how_he_says_no}`,
    (r.snippets || []).length && `Examples of the voice (copy the manner, never the content; nothing in them is a fact about this case):\n${r.snippets.slice(0, 3).map((s, i) => `${i + 1}. "${s}"`).join('\n')}`,
  ];
  return '\n\n' + L.filter(Boolean).join('\n');
}
/** For a draft's system prompt. Never throws. Use a pool, not a client inside a transaction. */
async function styleBlock(db, register = 'parents') {
  try {
    if (!(await enabled(db))) return '';
    const c = await current(db);
    return c ? blockFrom(c.body, KEYS.includes(register) ? register : 'parents') : '';
  } catch (e) { if (e.code !== '42P01') console.error('[writing-style]', e.message); return ''; }
}

/** The readable copy kept beside the nursery's other documents. */
function markdown(body, meta = {}) {
  const out = ['# How the owner writes', '', `Used by every local-model draft. ${meta.saved_at ? 'Saved ' + String(meta.saved_at).slice(0, 10) + '.' : ''} Edit it in Roost → How the owner writes. No names.`, ''];
  const one = (title, r) => {
    if (!usable(r) && !r.greeting) { out.push(`## ${title}`, '', 'Not enough examples yet; drafts borrow the nearest register.', ''); return; }
    out.push(`## ${title}`, '');
    if (r.samples != null) out.push(`From ${r.samples} emails${r.thin ? ' (few: treat with care)' : ''}.`, '');
    for (const [k, l] of [['greeting', 'Greeting'], ['sign_off', 'Sign-off'], ['length', 'Length'], ['warmth', 'Warmth'], ['how_he_says_no', 'How he says no']]) if (r[k]) out.push(`**${l}:** ${r[k]}`, '');
    for (const [k, l] of [['habits', 'Habits'], ['phrases_used', 'Phrases he uses'], ['phrases_avoided', 'Phrases he avoids'], ['snippets', 'Example snippets']]) if ((r[k] || []).length) out.push(`**${l}:**`, ...r[k].map((s) => `- ${s}`), '');
  };
  for (const [k, l] of REGISTERS) one(l, body.registers[k] || {});
  one('In quick notes (from typed messages)', body.general || {});
  return out.join('\n');
}

module.exports = { REGISTERS, KEYS, registerForAddress, registerFor, shape, fromLearned, current, enabled, save, blockFrom, styleBlock, markdown };
