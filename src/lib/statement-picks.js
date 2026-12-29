'use strict';
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** One line of the list the model picks from. */
const line = (c) => `#${c.id} [${c.framework}] ${c.area || ''} | ${c.aspect || ''} | ${c.age_range || ''} | ${c.statement_code} | ${c.statement_text}`;

/** The model's picks → rows of `pool`, in the model's order, once each. A pick that cannot be tied to one listed line is dropped. */
function match(picks, pool) {
  const byId = new Map(), byText = new Map(), out = [], seen = new Set();
  for (const c of pool) { byId.set(Number(c.id), c); const t = norm(c.statement_text); if (t) byText.set(t, (byText.get(t) || []).concat(c)); }
  for (const p of Array.isArray(picks) ? picks : []) {
    if (!p || typeof p !== 'object') continue;
    const code = norm(p.statement_code), text = norm(p.statement_text);
    let c = byId.get(Number(String(p.id == null ? '' : p.id).replace(/^#/, '') || NaN));
    if (c && !((code && code === norm(c.statement_code)) || (text && text === norm(c.statement_text)))) c = null;   // the id says one thing, the words another
    if (!c && text) {
      let same = byText.get(text) || [];
      if (same.length > 1) same = same.filter((x) => (code && code === norm(x.statement_code)) || (p.framework === x.framework && norm(p.age_range) === norm(x.age_range)));
      c = same.length === 1 ? same[0] : null;
    }
    if (!c || seen.has(Number(c.id))) continue;
    seen.add(Number(c.id));
    out.push(Object.assign({}, c, p._why ? { _why: String(p._why).slice(0, 200) } : {}));
  }
  return out;
}

/** Which frameworks to suggest from: the setting's own list when it has one, and never Fledge while Fledge is off. */
function frameworks(asked, active, fledgeOn) {
  const list = active && active.size ? [...active] : asked;
  return list.filter((f) => fledgeOn || String(f).toLowerCase() !== 'fledge');
}

module.exports = { line, match, frameworks };
