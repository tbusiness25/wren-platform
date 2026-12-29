'use strict';
/* b707 — a family is an id. Full names of children become "child #12", their parents "parent of child #12"; any other
 * name word from a family record (src/lib/name-gate.js, b704) becomes [name]; outside emails and phones are blanked.
 * Used on text BEFORE it is indexed, on a question before it is stored, and on every answer before it is shown.
 * Fails closed: if the names cannot be read, load() throws and nothing is indexed or answered. */
const gate = require('../name-gate');

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function load(db) {
  const words = await gate.loadNames(db);
  // the people who use this chat are not "family names" even if a record happens to share a first name
  try {
    const { rows } = await db.query(`SELECT lower(first_name) AS n FROM staff WHERE id IN (SELECT jsonb_array_elements_text(value::jsonb)::int FROM settings WHERE key = 'comms_manager_staff_ids')`);
    rows.forEach((r) => words.delete(r.n));
  } catch (_) { /* no list: nothing to allow */ }
  const full = new Map();
  const { rows } = await db.query('SELECT to_jsonb(c) AS j FROM children c ORDER BY id');
  for (const { j } of rows) {
    const put = (name, label) => {
      const t = String(name || '').trim().replace(/\s+/g, ' ');
      if (t.includes(' ') && t.length >= 6 && !full.has(t.toLowerCase())) full.set(t.toLowerCase(), label);
    };
    for (const f of [j.first_name, j.preferred_name, j.preferred_forename]) if (f) put(`${f} ${j.preferred_surname || j.last_name || ''}`, `child #${j.id}`), put(`${f} ${j.last_name || ''}`, `child #${j.id}`);
    for (const p of [j.parent_1_name, j.parent_2_name]) put(p, `parent of child #${j.id}`);
    for (const p of [j.emergency_contact_1_name, j.emergency_contact_2_name]) put(p, `contact of child #${j.id}`);
  }
  const keys = [...full.keys()].sort((a, b) => b.length - a.length);
  const res = [];
  for (let i = 0; i < keys.length; i += 400) res.push(new RegExp(`(?<![\\p{L}])(?:${keys.slice(i, i + 400).map((k) => esc(k).replace(/ /g, '\\s+')).join('|')})(?![\\p{L}])`, 'giu'));
  return {
    scrub(text) {
      let s = String(text == null ? '' : text);
      for (const re of res) s = s.replace(re, (m) => full.get(m.toLowerCase().replace(/\s+/g, ' ')) || '[name]');
      return gate.redact(s, words);
    },
    size: { words: words.size, full: full.size },
  };
}
let cached = null;
/** For the running server: ten minutes is fresh enough for a new family to be covered the same morning. */
async function cachedFor(db) {
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.n;
  const n = await load(db);
  cached = { at: Date.now(), n };
  return n;
}
module.exports = { load, cachedFor, forget: () => { cached = null; } };
