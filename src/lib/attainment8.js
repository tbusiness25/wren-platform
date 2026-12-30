'use strict';
// 30 Dec 2026: Attainment 8, the way the Department for Education adds it up. Out of 90:
//   English        the better of Language and Literature, counted twice when the pupil has both (once when they have only one)
//   Maths          counted twice
//   3 EBacc slots  best of sciences, computer science, history, geography and languages. Combined science ("Science") is worth two GCSEs, so it can fill two
//   3 open slots   best of whatever is left, the other English included
// Empty slots count as nothing. Progress 8 is NOT worked out: it compares each pupil with others who had the same Key Stage 2 results, and Wren
// holds neither. The pages used to show an invented number for it.
const POINTS = { 'A*': 8.5, A: 7, B: 5.5, C: 4, D: 3, E: 2, F: 1.5, G: 1, U: 0 };
const EBACC = ['Science', 'Biology', 'Chemistry', 'Physics', 'Computer Science', 'History', 'Geography', 'French', 'Spanish', 'German', 'Italian', 'Latin'];
const points = (g) => { const t = String(g == null ? '' : g).trim().toUpperCase().replace(/^GRADE\s*/, ''); if (t in POINTS) return POINTS[t]; const n = t.split(/[-/]/).map(Number).filter((x) => x >= 0 && x <= 9 && t !== ''); return n.length ? n.reduce((a, b) => a + b, 0) / n.length : 0; };

function attainment8(grades) {
  const g = Object.fromEntries(Object.entries(grades || {}).map(([k, v]) => [k === 'Mathematics' ? 'Maths' : k, points(v)]));
  const sum = (a) => a.reduce((x, y) => x + y, 0), lang = g['English Language'], lit = g['English Literature'];
  const both = lang != null && lit != null, english = Math.max(lang || 0, lit || 0), maths = g.Maths || 0;
  const rest = both ? [Math.min(lang, lit)] : [], e = [];
  for (const [s, p] of Object.entries(g)) {
    if (['English Language', 'English Literature', 'Maths'].includes(s)) continue;
    if (s === 'Science') e.push(p, p); else if (EBACC.includes(s)) e.push(p); else rest.push(p);
  }
  e.sort((a, b) => b - a); const ebacc = e.slice(0, 3), open = [...e.slice(3), ...rest].sort((a, b) => b - a).slice(0, 3);
  return { attainment8: Math.round((english * (both ? 2 : 1) + maths * 2 + sum(ebacc) + sum(open)) * 10) / 10, english, maths };
}
module.exports = { attainment8, points };
