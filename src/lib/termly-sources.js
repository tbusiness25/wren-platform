'use strict';

const TC = require('./termly-cycle');

// The settings this module reads. Duplicated as defaults so a schema where the
// b277 migration has not run yet still behaves — the Wren-native source works
// out of the box, which is the one that matters after this term.
//
// Task 665 (25 Dec 2026): Wren only. EyLog ended in October 2026, so a term is
// counted from Wren alone unless the settings row says otherwise. A source may
// carry the day it ended ('wren,eylog:2026-10-26'): it then still counts for a
// half-term that opened before that day, so what staff did in EyLog does not
// turn into "missed" when somebody looks back.
const DEFAULTS = {
  enabled: true,
  sources: ['wren'],
  eylog_tags: [],
  eylog_text_re: 'termly[[:space:]]+update',
};

const SETTING_KEYS = {
  enabled:       'termly_watcher_enabled',
  sources:       'termly_watcher_sources',
  eylog_tags:    'termly_watcher_eylog_tags',
  eylog_text_re: 'termly_watcher_eylog_text_re',
};

const SOURCE_IDS = ['wren', 'eylog'];

const csv = v => String(v == null ? '' : v).split(',').map(s => s.trim()).filter(Boolean);

async function loadSourceConfig(db) {
  const cfg = {
    enabled: DEFAULTS.enabled,
    sources: DEFAULTS.sources.slice(),
    ended: {},
    eylog_tags: DEFAULTS.eylog_tags.slice(),
    eylog_text_re: DEFAULTS.eylog_text_re,
  };
  try {
    const { rows } = await db.query(
      `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
      [Object.values(SETTING_KEYS)]);
    const m = Object.fromEntries(rows.map(r => [r.key, r.value]));

    if (m[SETTING_KEYS.enabled] != null) {
      cfg.enabled = !/^(off|false|0|no)$/i.test(String(m[SETTING_KEYS.enabled]).trim());
    }
    if (m[SETTING_KEYS.sources] != null) {
      // An unknown id is dropped rather than throwing: a typo in a settings row
      // must not take the watcher down, it must narrow it — and describeSources()
      // reports what was dropped so the typo is visible on the status endpoint.
      const wanted = csv(m[SETTING_KEYS.sources]).map(s => {
        const [, id, end] = /^([^:]*)(?::(\d{4}-\d{2}-\d{2}))?$/.exec(s.toLowerCase()) || [null, s.toLowerCase()];
        if (end) cfg.ended[id.trim()] = end;
        return id.trim();
      });
      cfg.sources = wanted.filter(s => SOURCE_IDS.includes(s));
      cfg.unknown_sources = wanted.filter(s => !SOURCE_IDS.includes(s));
    }
    if (m[SETTING_KEYS.eylog_tags] != null) cfg.eylog_tags = csv(m[SETTING_KEYS.eylog_tags]);
    if (m[SETTING_KEYS.eylog_text_re] != null) cfg.eylog_text_re = String(m[SETTING_KEYS.eylog_text_re]).trim();
  } catch (_) { /* no settings table — the defaults above are the shipped behaviour */ }
  return cfg;
}

/**
 * Human-readable account of what is switched on. Feeds GET /status, so a
 * misconfiguration is visible on a screen rather than only in a log line.
 */
function describeSources(cfg) {
  const out = [];
  for (const id of SOURCE_IDS) {
    const on = cfg.sources.includes(id);
    if (id === 'wren') {
      out.push({
        id, enabled: on,
        label: 'Wren — the "Progress Update & Tracking" box on an observation',
        detail: on
          ? 'A practitioner ticking the box on an observation in Wren completes that child\'s update.'
          : 'Switched off. Ticking the box in Wren will not publish anything.',
        matchers: ['observations.termly_update = true'],
      });
    } else {
      const matchers = ['observations.termly_update = true (whoever set it)'];
      if (cfg.eylog_tags.length) matchers.push(`obs_tags overlaps {${cfg.eylog_tags.join(',')}}`);
      if (cfg.eylog_text_re) matchers.push(`observation_text ~* '${cfg.eylog_text_re}'`);
      out.push({
        id, enabled: on,
        label: 'EyLog — observations imported by the nightly sync',
        detail: on && cfg.ended && cfg.ended[id]
          ? `Ended ${cfg.ended[id]}. Counted only for a half-term that opened before that day.`
          : on
          ? (cfg.eylog_tags.length
              ? 'Matching on the EyLog tag ids configured in Settings.'
              : 'No EyLog tag id is configured, so only the text fallback is matching. '
                + 'Use the tag preview to find the right id — see logs/b277.NOTES.md.')
          : 'Switched off. This is the setting to use once the setting has left EyLog.',
        matchers,
        needs_attention: on && !cfg.eylog_tags.length && !(cfg.ended && cfg.ended[id]),
      });
    }
  }
  if (cfg.unknown_sources && cfg.unknown_sources.length) {
    out.push({ id: null, enabled: false, label: 'Unrecognised source in settings',
      detail: `termly_watcher_sources names ${cfg.unknown_sources.join(', ')}, which is not a source Wren has. It has been ignored.`,
      matchers: [], needs_attention: true });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// The SQL each source contributes
// ═══════════════════════════════════════════════════════════════════════════
/**
 * A source is a predicate over ladn.observations plus a label for WHY a row
 * matched. Params are appended to a shared array so the two can be OR'd into one
 * query — the sweep runs hourly and one query beats two.
 *
 * `matched_by` is carried all the way onto the report row. When somebody asks in
 * six months why a document exists, the answer is on the document.
 */
function sourceClause(id, cfg, params) {
  if (id === 'wren') {
    // Wren-native: the flag, set by a person in Wren, on a row that did not come
    // from EyLog. Explicitly excluding eylog_ref keeps the two sources disjoint
    // so a row can never be counted twice or attributed to the wrong one.
    return { sql: `(o.eylog_ref IS NULL AND o.termly_update = true)`, matched: `'wren:flag'` };
  }
  if (id === 'eylog') {
    const parts = [];
    const labels = [];
    parts.push(`o.termly_update = true`);
    labels.push(`WHEN o.termly_update = true THEN 'eylog:flag'`);

    if (cfg.eylog_tags.length) {
      params.push(cfg.eylog_tags);
      const p = `$${params.length}`;
      parts.push(`o.obs_tags && ${p}::text[]`);
      labels.push(`WHEN o.obs_tags && ${p}::text[] THEN 'eylog:tag'`);
    }
    if (cfg.eylog_text_re) {
      params.push(cfg.eylog_text_re);
      const p = `$${params.length}`;
      // ~* is POSIX case-insensitive. A malformed regex in a settings row raises
      // 2201B at query time; the watcher catches it and reports the setting by
      // name rather than dying with "invalid regular expression".
      parts.push(`o.observation_text ~* ${p}`);
      labels.push(`WHEN o.observation_text ~* ${p} THEN 'eylog:text'`);
    }
    return {
      sql: `(o.eylog_ref IS NOT NULL AND (${parts.join(' OR ')}))`,
      matched: `CASE ${labels.join(' ')} ELSE 'eylog:unknown' END`,
    };
  }
  return null;
}

/**
 * Every completion signal inside one cycle.
 *
 * A "completion" is one observation. A child with two flagged observations in a
 * half-term has completed once — the EARLIEST is the completion, because that is
 * when the key person did the work and it is what the on-time maths has to be
 * measured against. Taking the latest would let a correction typed in week six
 * turn an on-time update into a late one.
 *
 * @param {object} db     pg pool (search_path already ladn)
 * @param {object} cycle  from src/lib/termly-cycle.js
 * @param {object} opts   { config, childIds, on, limit }
 * @returns {Promise<Array>} [{ child_id, staff_id, observation_id, source,
 *                              matched_by, completed_on, completed_at }]
 */
async function detectCompletions(db, cycle, opts = {}) {
  if (!cycle) return [];
  const cfg = opts.config || await loadSourceConfig(db);
  const ended = cfg.ended || {};
  const active = cfg.sources.filter(s => SOURCE_IDS.includes(s) && (!ended[s] || String(cycle.opens_on) < ended[s]));
  if (!active.length) return [];

  // The window is the half-term itself. An update written during the break that
  // follows still belongs to the cycle it was written FOR, so the window runs to
  // the day the NEXT cycle opens rather than to the last teaching day — which is
  // the same rule currentCycle() uses to decide which cycle is live.
  const from = cycle.opens_on;
  const to = opts.window_to || TC.ymd(new Date());
  const params = [from, to];

  const clauses = [];
  const cases = [];
  for (const id of active) {
    const c = sourceClause(id, cfg, params);
    if (!c) continue;
    clauses.push(c.sql);
    cases.push({ id, sql: c.sql, matched: c.matched });
  }
  if (!clauses.length) return [];

  let childFilter = '';
  if (Array.isArray(opts.childIds) && opts.childIds.length) {
    params.push(opts.childIds.map(Number).filter(Number.isFinite));
    childFilter = ` AND o.child_id = ANY($${params.length}::int[])`;
  }

  const sourceCase = cases.map(c => `WHEN ${c.sql} THEN '${c.id}'`).join(' ');
  const matchedCase = cases.map(c => `WHEN ${c.sql} THEN ${c.matched}`).join(' ');

  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 500, 1), 2000);

  const { rows } = await db.query(`
    SELECT DISTINCT ON (o.child_id)
           o.child_id,
           o.id           AS observation_id,
           o.staff_id,
           o.eylog_ref,
           to_char(o.created_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS completed_on,
           o.created_at                             AS completed_at,
           CASE ${sourceCase} ELSE 'unknown' END    AS source,
           CASE ${matchedCase} ELSE 'unknown' END   AS matched_by
      FROM observations o
     WHERE (o.created_at AT TIME ZONE 'Europe/London') >= $1::date
       AND (o.created_at AT TIME ZONE 'Europe/London') <  ($2::date + 1)
       AND COALESCE(o.review_status, 'published') = 'published'
       AND o.deleted_at IS NULL
       AND COALESCE(o.dsl_only, false) = false
       AND o.child_id IS NOT NULL
       AND (${clauses.join(' OR ')})${childFilter}
     ORDER BY o.child_id, o.created_at ASC, o.id ASC
     LIMIT ${limit}`, params);

  return rows.map(r => ({
    child_id: r.child_id,
    observation_id: r.observation_id,
    staff_id: r.staff_id || null,
    source: r.source,
    source_ref: r.eylog_ref || `obs:${r.observation_id}`,
    matched_by: r.matched_by,
    completed_on: r.completed_on,
    completed_at: r.completed_at,
    cycle_key: cycle.key,
  }));
}

/**
 * One child, one cycle — the hook path. Same rules as the sweep, so a document
 * created by the tick-the-box hook is identical to one the sweep would have
 * created an hour later.
 */
async function detectForChild(db, cycle, childId, opts = {}) {
  const list = await detectCompletions(db, cycle, Object.assign({}, opts, { childIds: [childId], limit: 1 }));
  return list[0] || null;
}

async function previewSources(db, cycle, opts = {}) {
  if (!cycle) return { cycle: null, tags: [], text_matches: null, flagged: null };
  const cfg = opts.config || await loadSourceConfig(db);
  const to = opts.window_to || TC.ymd(new Date());

  const { rows: tagRows } = await db.query(`
    SELECT t.tag,
           count(*)                       AS observations,
           count(DISTINCT o.child_id)     AS children,
           count(DISTINCT o.staff_id)     AS staff
      FROM observations o
      CROSS JOIN LATERAL unnest(COALESCE(o.obs_tags, ARRAY[]::text[])) AS t(tag)
     WHERE o.eylog_ref IS NOT NULL AND o.deleted_at IS NULL
       AND o.created_at >= $1::date AND o.created_at < ($2::date + 1)
     GROUP BY t.tag
     ORDER BY count(DISTINCT o.child_id) DESC, count(*) DESC
     LIMIT 40`, [cycle.opens_on, to]);

  // How many children are OWED an update this cycle — the number a real termly
  // tag's "children" count should be close to.
  const { rows: owedRows } = await db.query(
    `SELECT count(*) AS n FROM children WHERE is_active = true`);

  let textMatches = null;
  if (cfg.eylog_text_re) {
    try {
      const { rows } = await db.query(`
        SELECT count(*) AS observations, count(DISTINCT child_id) AS children
          FROM observations
         WHERE eylog_ref IS NOT NULL AND deleted_at IS NULL
           AND created_at >= $1::date AND created_at < ($2::date + 1)
           AND observation_text ~* $3`, [cycle.opens_on, to, cfg.eylog_text_re]);
      textMatches = { pattern: cfg.eylog_text_re, ...rows[0] };
    } catch (e) {
      textMatches = { pattern: cfg.eylog_text_re, error: `That regular expression is not valid (${e.code || e.message}). Fix settings.termly_watcher_eylog_text_re.` };
    }
  }

  const { rows: flagRows } = await db.query(`
    SELECT count(*) FILTER (WHERE eylog_ref IS NOT NULL)  AS eylog,
           count(*) FILTER (WHERE eylog_ref IS NULL)      AS wren
      FROM observations
     WHERE termly_update = true AND deleted_at IS NULL
       AND created_at >= $1::date AND created_at < ($2::date + 1)`, [cycle.opens_on, to]);

  return {
    cycle: { key: cycle.key, label: cycle.label, from: cycle.opens_on, to },
    active_children: Number(owedRows[0] ? owedRows[0].n : 0),
    tags: tagRows.map(r => ({
      tag: r.tag,
      observations: Number(r.observations),
      children: Number(r.children),
      staff: Number(r.staff),
      configured: cfg.eylog_tags.includes(String(r.tag)),
    })),
    text_matches: textMatches,
    flagged: { eylog: Number(flagRows[0].eylog), wren: Number(flagRows[0].wren) },
    how_to_read: 'A termly-update tag touches roughly one observation per child per half-term: '
      + 'its "children" count should be close to the number of active children and its '
      + '"observations" count close to the same. A tag with far more observations than '
      + 'children is a general tag, not this one.',
  };
}

module.exports = {
  SOURCE_IDS, SETTING_KEYS, DEFAULTS,
  loadSourceConfig, describeSources,
  detectCompletions, detectForChild, previewSources,
};
