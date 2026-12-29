'use strict';
/**
 * b182 — Phonics ↔ framework linkage.
 *
 * Maps every Wren Phonics checkpoint (the 7 Phase-1 listening aspects, the six
 * phases, and each GPC in the content pack) onto the Literacy → Reading/Writing
 * sub-areas of whichever framework the setting has made ACTIVE
 * (settings.default_framework — written by the b180 Framework Builder).
 *
 * Deliberately conservative. Frameworks differ in shape:
 *   • fledge          Literacy exists, but has NO sub_area — it bands Literacy by age
 *                     in `aspect` ("Band 4 — Stretching wings"). We leave sub_area NULL.
 *   • b180 custom     Literacy → Comprehension / Word Reading / Writing in `sub_area`.
 *   • Birth to 5      Literacy → Reading / Writing in `aspect`; `sub_area` is empty. Both
 *                     editions: only statements still offered are looked at, so the map
 *                     follows whichever edition is in use.
 * Where a strand genuinely has no counterpart we write the row with NULLs and
 * match_quality='unmatched' rather than inventing a mapping — an unmatched row is
 * a visible gap a practitioner can fix; a wrong row is a lie in the tracker.
 */

const fs = require('fs');
const path = require('path');

const CONTENT_DIR = path.join(__dirname, '../content/phonics');
const GPC_FILES = [
  'phase2-learning-gpc.json', 'phase3-learning-gpc.json', 'phase4-learning-gpc.json',
  'phase5-school-readiness-gpc.json', 'phase6-school-readiness-gpc.json',
];

function readJSON(rel) {
  try { return JSON.parse(fs.readFileSync(path.join(CONTENT_DIR, rel), 'utf8')); }
  catch (e) { return null; }
}

// Wren's three phases (SPEC.md): Introduction=1, Learning=2-4, School Readiness=5-6.
function wrenPhaseOf(phase) {
  const n = Number(phase);
  if (n <= 1) return 'introduction';
  if (n <= 4) return 'learning';
  return 'school_readiness';
}

const PHASE_LABELS = {
  1: 'Introduction — the 7 listening aspects',
  2: 'Learning — Phase 2 GPCs (s a t p i n …)',
  3: 'Learning — Phase 3 digraphs and long vowels',
  4: 'Learning — Phase 4 adjacent consonants',
  5: 'School readiness — Phase 5 alternative spellings',
  6: 'School readiness — Phase 6 suffixes and prefixes',
};

/**
 * Every checkpoint we want a framework row for, strand-agnostic.
 * Each entry is expanded into a reading row and a writing row.
 */
let _checkpoints = null;            // the content pack ships with the code, so read it once
function phonicsCheckpoints() {
  if (_checkpoints) return _checkpoints;
  const out = [];

  // The 7 Phase-1 listening aspects — pre-letter, but they ARE the phonics start.
  for (const a of (readJSON('phase1-introduction.json') || [])) {
    out.push({ ref: `aspect:${a.code}`, kind: 'aspect', phase: 1, label: a.name || a.code });
  }

  // The six phases themselves — the coarse checkpoint a tracker actually shows.
  for (let p = 1; p <= 6; p++) {
    out.push({ ref: `phase:${p}`, kind: 'phase', phase: p, label: PHASE_LABELS[p] });
  }

  // Every GPC in the pack.
  for (const f of GPC_FILES) {
    for (const g of (readJSON(f) || [])) {
      if (!g || !g.grapheme) continue;
      out.push({
        ref: `gpc:${g.grapheme}`, kind: 'gpc', phase: Number(g.phase) || null,
        label: `${g.grapheme} ${g.ipa || ''}`.trim(),
      });
    }
  }
  _checkpoints = out;
  return out;
}

// ── Framework shape discovery ────────────────────────────────────────────────

const LITERACY_AREA_RX = /litera/i;
// Fallback areas if a framework has no "Literacy" at all (some settings fold
// early reading into Communication & Language).
const FALLBACK_AREA_RX = /communication|language|english/i;

const READING_SUB_RX = /word reading|reading|decod|phonic/i;
const WRITING_SUB_RX = /writing|transcription|spell|handwrit/i;

// Statement text that genuinely IS about phonics — used to pin an exact statement_id.
// Each phase looks for the statement that says what the phase teaches, best first; only
// then for anything about phonics or writing at all. Read against both editions of Birth
// to 5 Matters and against Development Matters (scripts/yes-20261227/test-phonics-map.js).
const PHONICS_TEXT_RX =
  /phonic|grapheme|phoneme|blend|segment|sound out|initial sound|letter sound|rhyme|rhym|alliterat|sounds? in words|decod/i;
// 'name' alone matches "recognises their own name", which is a READING statement;
// that mis-pinned phase:2:writing on fledge before this.
const WRITING_TEXT_RX = /\bwrit(e|es|ing|ten)\b|makes? marks|mark[- ]?making|letter[- ]like|\bspell/i;
const WRITING_TEXT_RX_LOOSE = /\bmarks?\b|form(s|ing)? letters|handwrit|pencil/i;

const SOUNDS_TO_LETTERS_RX =
  /link(s|ing)? sounds? to letters|letters? by saying the sounds?|sounds? and then writing/i;
const DIGRAPH_RX = /digraph|letter groups?/i;
const PHASE_TEXT_RX = {
  // listening: rhythm, rhyme, syllables, first sounds
  1: { reading: [/phonolog|phonemic/i, /alliterat|syllab/i] },
  2: { reading: [SOUNDS_TO_LETTERS_RX], writing: [SOUNDS_TO_LETTERS_RX] },
  3: { reading: [DIGRAPH_RX, SOUNDS_TO_LETTERS_RX], writing: [SOUNDS_TO_LETTERS_RX] },
  // words and sentences
  4: { reading: [/decodable words|read .*(words|phrases) and .*sentences/i],
       writing: [/writ(e|es|ing) .*sentences/i] },
};

/**
 * Where a band label starts, for putting bands in age order: "Range 6 (48-71 months)" → 48,
 * "2½–3½" → 30, "Children in Reception" → 48, "birth–18m" → 0. A label with no age in it
 * ("Step 3") gives its number, marked as not an age. null = cannot tell.
 */
function bandStart(label) {
  const raw = String(label || '').toLowerCase().replace(/(\d)½/g, '$1.5').replace(/½/g, '0.5');
  const inside = (raw.match(/\(([^)]*)\)/) || [])[1];
  const s = inside && /\d|birth/.test(inside) ? inside : raw;
  if (/^\s*birth/.test(s)) return { n: 0, age: true };
  if (!/\d/.test(s)) {
    if (/reception/.test(s)) return { n: /end of/.test(s) ? 60 : 48, age: true };
    if (/pre-?school|nursery/.test(s)) return { n: 36, age: true };
    return null;
  }
  const m = s.match(/(\d+(?:\.\d+)?)\s*(m\b|months?\b)?/);
  const n = parseFloat(m[1]);
  if (/^\s*(step|band|stage|phase|range|level)\s*\d/.test(s)) return { n, age: false };
  if (m[2]) return { n, age: true };
  if (/year|yrs?\b/.test(s) || /\.5/.test(s)) return { n: n * 12, age: true };
  return { n, age: true };             // "30-50", "60+": months
}

/** Bands youngest first. If any label cannot be placed, the order they came in stands. */
function bandsByAge(labels) {
  const keyed = labels.map((label, i) => ({ label, i, at: bandStart(label) }));
  if (keyed.some(k => !k.at) || new Set(keyed.map(k => k.at.age)).size > 1) return labels.slice();
  return keyed.sort((x, y) => x.at.n - y.at.n || x.i - y.i).map(k => k.label);
}

/**
 * Load one framework's structure: its areas and every statement still offered.
 * Bands may live in `age_range` (b180 wizard + most sets) — we read that column.
 */
async function loadFrameworkShape(db, framework) {
  const { rows } = await db.query(
    `SELECT id, area, sub_area, aspect, age_range, statement_text, ordinal
       FROM framework_statements
      WHERE framework = $1 AND is_active
      ORDER BY ordinal NULLS LAST, id`, [framework]);
  if (!rows.length) return null;

  const areas = [];
  for (const r of rows) if (r.area && !areas.includes(r.area)) areas.push(r.area);

  return { framework, rows, areas };
}

/** The age bands of ONE area, youngest first (ids and load order say nothing about age). */
function bandsOf(shape, area) {
  const labels = [];
  for (const r of shape.rows) {
    if (r.area === area && r.age_range && !labels.includes(r.age_range)) labels.push(r.age_range);
  }
  return bandsByAge(labels);
}

/**
 * Which band does a phonics phase belong in?
 *   Phase 1 (listening, pre-school)  → second-to-last band
 *   Phase 2-4 (Reception decoding)   → last band
 *   Phase 5-6 (Y1/Y2)                → null — genuinely beyond an EY framework
 * With <2 bands we return null rather than force one.
 */
function bandForPhase(bands, phase) {
  if (!bands || bands.length < 2) return null;
  const n = Number(phase);
  if (n <= 1) return bands[bands.length - 2];
  if (n <= 4) return bands[bands.length - 1];
  return null;
}

/** Pick the Literacy area (or the honest fallback), else null. */
function pickArea(shape) {
  if (!shape) return null;
  return shape.areas.find(a => LITERACY_AREA_RX.test(a))
      || shape.areas.find(a => FALLBACK_AREA_RX.test(a))
      || null;
}

/** Sub-areas (or aspects) that exist inside `area` for this framework. */
function subAreasOf(shape, area) {
  const set = [];
  for (const r of shape.rows) {
    if (r.area !== area) continue;
    for (const s of [r.sub_area, r.aspect]) if (s && !set.includes(s)) set.push(s);
  }
  return set;
}

/**
 * Best statement inside (area, sub_area, band) whose text really is about
 * phonics/writing. Returns { id } or null — null means "structure matched but
 * no specific statement", which we record as 'heuristic', not 'exact'.
 */
function pickStatement(shape, { area, sub_area, band, strand, phase }) {
  const inScope = shape.rows.filter(r =>
    r.area === area &&
    (sub_area ? r.sub_area === sub_area || r.aspect === sub_area : true) &&
    (band ? r.age_range === band : true));
  if (!inScope.length) return null;
  // First what this phase teaches, then any statement that names the phonics/writing behaviour.
  const own = (PHASE_TEXT_RX[Number(phase)] || {})[strand] || [];
  const tiers = own.concat(strand === 'writing'
    ? [WRITING_TEXT_RX, WRITING_TEXT_RX_LOOSE]
    : [PHONICS_TEXT_RX]);
  for (const rx of tiers) {
    const hit = inScope.find(r => rx.test(r.statement_text || ''));
    if (hit) return hit;
  }
  return null;
}

/**
 * Build (but do not write) every map row for one framework.
 */
async function buildMapRows(db, framework) {
  const shape = await loadFrameworkShape(db, framework);
  if (!shape) return [];

  const area = pickArea(shape);
  const subs = area ? subAreasOf(shape, area) : [];
  const bands = area ? bandsOf(shape, area) : [];
  const readingSub = subs.find(s => READING_SUB_RX.test(s)) || null;
  const writingSub = subs.find(s => WRITING_SUB_RX.test(s)) || null;

  const rows = [];
  for (const cp of phonicsCheckpoints()) {
    const band = bandForPhase(bands, cp.phase);
    for (const strand of ['reading', 'writing']) {
      const sub = strand === 'writing' ? writingSub : readingSub;
      // Phase 1 is listening, before letters: it has no writing counterpart at all. Record
      // the row as unmatched rather than pretending oral blending is a writing skill.
      const strandApplies = !(Number(cp.phase) === 1 && strand === 'writing');

      let a = null, s = null, b = null, stmt = null, quality = 'unmatched';
      if (area && strandApplies) {
        a = area;
        s = sub;                 // may legitimately be null (fledge has no sub_areas)
        b = band;                // null for phases 5-6: an EY framework stops at school entry
        // Only pin a statement when the phase actually lands in a band. Phases 5-6
        // are Y1/Y2 — pinning them to a Reception statement would read as an
        // assessed match in the tracker when the framework simply doesn't go there.
        stmt = b ? pickStatement(shape, { area: a, sub_area: s, band: b, strand, phase: cp.phase }) : null;
        quality = stmt ? 'exact' : 'heuristic';
      }

      rows.push({
        phonics_ref: `${cp.ref}:${strand}`,
        phonics_kind: cp.kind,
        strand,
        phase: cp.phase,
        wren_phase: wrenPhaseOf(cp.phase),
        label: cp.label,
        framework,
        area: a,
        sub_area: s,
        age_range: b,
        statement_id: stmt ? stmt.id : null,
        match_quality: quality,
      });
    }
  }
  return rows;
}

/**
 * Upsert the map for the given frameworks (default: the active framework, plus
 * fledge, plus every custom framework the b180 builder has created).
 * Returns a per-framework summary.
 */
async function seedPhonicsFrameworkMap(db, opts = {}) {
  let frameworks = opts.frameworks;
  if (!frameworks || !frameworks.length) {
    frameworks = [];
    const active = await getActiveFramework(db);
    if (active) frameworks.push(active);
    // fledge-off (2026-10-26): Fledge is only mapped while the switch is on.
    if (!frameworks.includes('fledge') &&
        await require('./fledge-switch').isFledgeEnabled(db)) frameworks.push('fledge');
    // Every framework the b180 wizard built.
    try {
      const { rows } = await db.query(
        `SELECT framework FROM framework_meta WHERE is_custom = true`);
      for (const r of rows) if (!frameworks.includes(r.framework)) frameworks.push(r.framework);
    } catch (e) { /* framework_meta only exists once b180 has been applied */ }
  }

  const summary = [];
  for (const fw of frameworks) {
    const rows = await buildMapRows(db, fw);
    if (!rows.length) { summary.push({ framework: fw, rows: 0, note: 'no framework_statements' }); continue; }
    for (const r of rows) {
      await db.query(`
        INSERT INTO phonics_framework_map
          (phonics_ref, phonics_kind, strand, phase, wren_phase, label,
           framework, area, sub_area, age_range, statement_id, match_quality)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (framework, phonics_ref) DO UPDATE SET
          phonics_kind = EXCLUDED.phonics_kind, strand = EXCLUDED.strand,
          phase = EXCLUDED.phase, wren_phase = EXCLUDED.wren_phase, label = EXCLUDED.label,
          area = EXCLUDED.area, sub_area = EXCLUDED.sub_area, age_range = EXCLUDED.age_range,
          statement_id = EXCLUDED.statement_id, match_quality = EXCLUDED.match_quality,
          updated_at = now()
      `, [r.phonics_ref, r.phonics_kind, r.strand, r.phase, r.wren_phase, r.label,
          r.framework, r.area, r.sub_area, r.age_range, r.statement_id, r.match_quality]);
    }
    const counts = rows.reduce((m, r) => { m[r.match_quality] = (m[r.match_quality] || 0) + 1; return m; }, {});
    summary.push({ framework: fw, rows: rows.length, ...counts });
  }
  return summary;
}

/**
 * The map for one framework, for showing. The stored rows if there are any and they are up to
 * date; otherwise the same rows worked out on the spot, so a new nursery, a change of framework
 * or a new edition never meets an empty or out-of-date map. Writes nothing.
 */
async function readMap(db, framework) {
  const { rows } = await db.query(
    `SELECT m.id, m.phonics_ref, m.phonics_kind, m.strand, m.phase, m.wren_phase, m.label, m.framework,
            m.area, m.sub_area, m.age_range, m.statement_id, m.match_quality, m.created_at, m.updated_at,
            (m.statement_id IS NOT NULL AND NOT COALESCE(s.is_active, false)) AS out_of_date
       FROM phonics_framework_map m
       LEFT JOIN framework_statements s ON s.id = m.statement_id
      WHERE m.framework = $1`, [framework]);
  const stored = rows.length && !rows.some(r => r.out_of_date);
  const out = stored ? rows.map(({ out_of_date, ...r }) => r) : await buildMapRows(db, framework);
  return out.sort((x, y) => (x.phase == null) - (y.phase == null) || x.phase - y.phase
    || x.phonics_kind.localeCompare(y.phonics_kind) || x.phonics_ref.localeCompare(y.phonics_ref));
}

/** settings.default_framework — what b180 writes when a setting adopts its own curriculum. */
async function getActiveFramework(db) {
  try {
    const { rows } = await db.query(
      `SELECT value FROM settings WHERE key = 'default_framework' LIMIT 1`);
    // fledge-off (2026-10-26): was `|| 'fledge'`. The switch now decides — no row, or a
    // row still saying 'fledge' while Fledge is off, both read as Birth to 5 Matters.
    void rows;
    return await require('./fledge-switch').effectiveDefaultFramework(db);
  } catch (e) { return require('./fledge-switch').OFF_FALLBACK; }
}

module.exports = {
  seedPhonicsFrameworkMap, getActiveFramework, buildMapRows, readMap,
  phonicsCheckpoints, wrenPhaseOf, bandForPhase, bandsByAge,
};
