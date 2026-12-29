'use strict';
/* Wren Phonics — made-up words we never print or show (27 Dec 2026).
 *
 * The word makers join letters at random, and one of the results that reached a children's game was an obscene word.
 * Nothing stopped it: the makers only checked that a word was decodable and NOT a real word, so a rude word that is
 * missing from the dictionary passed. This list is checked by the word makers and by the build. It catches a word
 *   1. by spelling, with doubled letters counted as one ("jizz" and "jiz" are the same);
 *   2. by sound, so a word that looks harmless but is blended into a rude or racist one is caught too
 *      (a digraph is read with every sound the programme teaches for it: "ou" as in out, soup and young);
 *   3. for the few worst words, also when only one sound is different.
 * The list is a net, not a judge: a person still reads every new made-up word before it is printed.
 */

const fs = require('fs');
const path = require('path');

// Sounds joined by dots, written with the keys on the right-hand side of SOUNDS below.
const BY_SOUND = `
k.l.i.t k.u.n.t f.u.k d.i.k k.o.k p.r.i.k t.i.t t.w.o.t t.w.a.t w.o.n.k w.a.n.k sh.i.t sh.ai.t sh.igh.t p.i.s p.oo p.oo.p w.ee
w.ee.w p.ee k.r.a.p t.ur.d f.ar.t p.ar.p b.u.m ar.s a.s b.i.ch s.l.u.t s.l.a.g h.or h.oa t.ar.t g.i.t n.o.b s.o.d b.oo.b t.i.t.s
b.u.g.ur k.oo.ch k.w.i.m k.w.ai.m k.w.ee.f sh.a.g b.o.n.k b.oo.n.k h.u.m.p b.oa.n.ur k.u.m j.i.z j.i.s s.p.oo.j s.p.oo.g s.p.ur.m s.p.u.ng.k
p.oo.b p.ee.n.i.s w.i.l.ee m.i.n.j f.a.n.ee p.or.n m.i.l.f d.i.l.f g.i.m.p s.e.k.s s.m.e.k.s s.k.o.k.s s.k.u.k m.u.f k.a.k
k.oo.n n.i.g n.i.g.ur n.ai.g s.p.i.k g.oo.k g.oo.k.s ch.i.ng.k y.i.d k.igh.k w.o.p d.ai.g.oa p.a.k.i j.a.p g.i.p g.i.p.oa w.o.g n.a.z.i k.r.or.t
p.oo.f p.uu.f d.igh.k f.a.g l.e.z l.e.s m.o.ng s.p.a.z s.p.a.s s.p.ur.g t.ar.d r.e.t.ar.d s.p.e.sh s.p.a.k
s.k.a.g s.k.a.ng.k s.m.a.k s.p.l.i.f d.oa.p d.oo.sh k.r.a.k h.oa.m.oa ch.oa.d t.o.s.ur d.o.ng m.i.ng v.o.m s.n.o.t s.k.u.z s.k.u.m
sh.i.z sh.i.th sh.ai.z g.l.i.z h.e.l d.a.m b.l.u.d.ee b.o.l.o.k`.trim().split(/\s+/);
const BY_SPELLING = `clit cooch skag shith jiss jis jizz shizz glizz jozz jezz smex shass zass lezz lez scuck juck vuck vuk wuck wuk nuck fruck
kueng slaig slarg slurn crarp poong poup spoog spurg spesh scuzz snid gis giz giss sniss quaim quilf naig caig gayr frars yars brarz
parp boonk wowp broob shieth shais shaz shezz coon spic wop yid kike dago paki poof spaz mong
fuex serx smek wunk wownk spis scang siff piff pliff meff nazz`.trim().split(/\s+/);
const WORST = ['f.u.k', 'sh.i.t', 'k.u.n.t', 'k.l.i.t'];   // also caught when ONE sound is swapped or added (each spelling read with its first sound)

// Every sound a spelling can have in the programme. Letters not listed say themselves.
const SOUNDS = {
  c: 'k', ck: 'k', ch: 'ch|k|sh', tch: 'ch', ph: 'f', wh: 'w', ve: 'v', ff: 'f', ll: 'l', ss: 's', zz: 'z', s: 's|z', x: 'k s', qu: 'k w',
  ng: 'ng', nk: 'ng k', y: 'y|ee|igh', ay: 'ai', 'a-e': 'ai', eigh: 'ai', ei: 'ai|ee', ey: 'ai|ee', ea: 'ee|e', 'e-e': 'ee', ie: 'igh|ee',
  'i-e': 'igh', oe: 'oa', 'o-e': 'oa', ow: 'ow|oa', oo: 'oo|uu', oo_s: 'uu', ue: 'oo', ew: 'oo', 'u-e': 'oo', ou: 'ow|oo|u',
  er: 'ur', ir: 'ur', ear: 'ear|ur|air', are: 'air', au: 'or', aw: 'or', ore: 'or', oor: 'or', our: 'or', ure: 'or', oy: 'oi',
};
const flat = (w) => String(w).toLowerCase().replace(/([a-z])\1+/g, '$1');
const SPELL = new Set(BY_SPELLING.map(flat)), SOUND = new Set(BY_SOUND);
const near = (a, b) => {
  if (a.length === b.length) return a.filter((x, i) => x !== b[i]).length <= 1;
  return a.length - b.length === 1 && a.some((_, i) => a.slice(0, i).concat(a.slice(i + 1)).join('.') === b.join('.'));
};

// All the ways a list of spellings can be read. Two-letter blends ("cl", "nt") are split into their letters first.
function readings(graphemes) {
  let out = [[]];
  const parts = [].concat(...graphemes.map((g) => { g = String(g).toLowerCase(); return /^(?:[bcfgpst][lr]|dr|s[ckmnptw]|n[dt]|[fl]t|lf)$/.test(g) ? g.split('') : [g]; }));
  for (const g of parts) {
    const ways = (SOUNDS[g] || g).split('|');
    out = [].concat(...out.map((o) => ways.map((s) => o.concat(s.split(' ')))));
  }
  return out;
}
// Why a made-up word may not be used, or '' when it is not on the list. `graphemes` = its sound buttons.
function unsuitable(word, graphemes) {
  if (SPELL.has(flat(word))) return 'spelling';
  const all = readings(graphemes && graphemes.length ? graphemes : String(word).split(''));
  const hit = all.find((r) => SOUND.has(r.join('.')));
  if (hit) return 'sounds like ' + hit.join('-');
  const worst = WORST.find((w) => near(all[0], w.split('.')));
  return worst ? 'one sound away from ' + worst.replace(/\./g, '-') : '';
}
// Stops a build: `words` = [{word, sound_buttons}] or plain strings, `where` = the file being written.
function assertSuitable(words, where, segment) {
  const bad = (words || []).map((w) => (typeof w === 'string' ? { word: w } : w))
    .map((w) => ({ w: w.word, why: unsuitable(w.word, w.sound_buttons || (segment && segment(w.word))) })).filter((x) => x.why);
  if (bad.length) throw new Error(`Unsuitable made-up word in ${where}: ${bad.map((b) => `${b.w} (${b.why})`).join(', ')}. Choose another word: see unsuitable-words.js`);
}
// Every made-up word in a folder of JSON files (anything under a key with "nonsense" in its name).
function madeUpWords(dir) {
  const out = [];
  const walk = (o, file, on) => {
    if (Array.isArray(o)) o.forEach((v) => (on && typeof v === 'string' && /^[a-z]{3,}$/.test(v) ? out.push({ word: v, file }) : walk(v, file, on)));
    else if (o && typeof o === 'object') {
      if (on && typeof o.word === 'string') out.push({ word: o.word, sound_buttons: o.sound_buttons || o.segs, file });
      for (const [k, v] of Object.entries(o)) if (k !== 'sound_buttons' && k !== 'segs') walk(v, file, on || /nonsense/i.test(k));
    }
  };
  const go = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) go(f); else if (e.name.endsWith('.json')) walk(JSON.parse(fs.readFileSync(f, 'utf8')), f, /nonsense/i.test(e.name));
    }
  };
  if (fs.existsSync(dir)) go(dir);
  return out;
}
module.exports = { unsuitable, assertSuitable, readings, madeUpWords };

// node scripts/phonics/unsuitable-words.js [folder...]   reads every made-up word there; stops with an error if one is on the list
if (require.main === module) {
  const root = path.join(__dirname, '../..');
  const dirs = process.argv.length > 2 ? process.argv.slice(2) : ['src/content/phonics/programme', 'landing/public/phonics-app/data'].map((d) => path.join(root, d));
  const words = [].concat(...dirs.map(madeUpWords));
  const bad = words.map((w) => ({ w, why: unsuitable(w.word, w.sound_buttons) })).filter((x) => x.why);
  for (const b of bad) console.error(`  UNSUITABLE ${b.w.word} (${b.why}) in ${path.relative(root, b.w.file)}`);
  console.log(`${new Set(words.map((w) => w.word)).size} different made-up words read, ${bad.length} on the list`);
  process.exit(bad.length || !words.length ? 1 : 0);
}
