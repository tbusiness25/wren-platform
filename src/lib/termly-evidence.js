'use strict';

const TU = require('./termly-update');
const { notRemoved } = require('./removed-next-steps');
const TC = require('./termly-cycle');

const GROUPS = [
  { key: 'observations', label: 'Observations' },
  { key: 'tracking',     label: 'Tracking' },
  { key: 'planned',      label: 'Planned activities, with results' },
  { key: 'next_steps',   label: 'Next steps set last term' },
  { key: 'about_me',     label: 'About me and interests' },
  { key: 'parent_voice', label: 'From the family' },
  { key: 'attendance',   label: 'Attendance this term' },
  { key: 'milestones',   label: 'First words, phonics, two-year check, SEN support' },
  { key: 'wellbeing',    label: 'Wellbeing and involvement' },
  { key: 'key_moments',  label: 'Key moments' },
];
const GROUP_KEYS = GROUPS.map(g => g.key);
const PICK_MODES = ['recent', 'linked', 'starred'];

const DEFAULT_PICKS = Object.freeze({
  observations: { on: true, per_month: 2, months: 12, pick: 'recent' },
  tracking:     { on: true, snapshots: 2 },
  planned:      { on: true },
  next_steps:   { on: true },
  about_me:     { on: true },
  parent_voice: { on: true },
  attendance:   { on: true },
  milestones:   { on: true },
  wellbeing:    { on: true },
  key_moments:  { on: true },
});

const clampInt = (v, lo, hi, dflt) => {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
};

/** Any stored or posted picks → the full, valid shape. Unknown keys are dropped. */
function normalisePicks(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const out = {};
  for (const key of GROUP_KEYS) {
    const d = DEFAULT_PICKS[key];
    const g = (src[key] && typeof src[key] === 'object') ? src[key] : {};
    const o = { on: g.on === undefined ? d.on : !!g.on };
    if (key === 'observations') {
      o.per_month = clampInt(g.per_month, 1, 6, d.per_month);
      o.months = clampInt(g.months, 1, 24, d.months);
      o.pick = PICK_MODES.includes(g.pick) ? g.pick : d.pick;
    }
    if (key === 'tracking') o.snapshots = clampInt(g.snapshots, 1, 4, d.snapshots);
    out[key] = o;
  }
  return out;
}

async function getSetting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    return rows.length && rows[0].value != null ? rows[0].value : fallback;
  } catch (_) { return fallback; }
}
const truthy = v => ['true', 'on', '1', 'yes'].includes(String(v == null ? '' : v).trim().toLowerCase());

/** Does Wren draft a termly update with the model when one is started? Default: no. */
async function aiDraftDefault(db) { return truthy(await getSetting(db, 'termly_ai_draft_default', 'false')); }
/** Is "Suggest wording" offered at all? Default: no. */
async function suggestEnabled(db) { return truthy(await getSetting(db, 'termly_suggest_wording', 'false')); }

// ═══════════════════════════════════════════════════════════════════════════
// Picks: this update's → mine → the room's → Wren's
// ═══════════════════════════════════════════════════════════════════════════
async function loadPresets(db, staffId, roomId) {
  const { rows } = await db.query(`
    SELECT scope, staff_id, room_id, config FROM termly_evidence_presets
     WHERE (scope = 'staff' AND staff_id = $1) OR (scope = 'room' AND room_id = $2)`,
    [staffId || 0, roomId || 0]);
  return {
    mine: (rows.find(r => r.scope === 'staff') || {}).config || null,
    room: (rows.find(r => r.scope === 'room') || {}).config || null,
  };
}

async function ensureState(db, row, staffId) {
  const { rows } = await db.query(`
    INSERT INTO termly_evidence_state (report_id, child_id, opened_by)
    VALUES ($1, $2, $3)
    ON CONFLICT (report_id) DO UPDATE SET updated_at = termly_evidence_state.updated_at
    RETURNING *`, [row.id, row.child_id, staffId]);
  return rows[0];
}

async function resolvePicks(db, row, staffId) {
  const state = await ensureState(db, row, staffId);
  const presets = await loadPresets(db, staffId, row.room_id);
  let source = 'wren', raw = DEFAULT_PICKS;
  if (state.picks) { source = 'this_update'; raw = state.picks; }
  else if (presets.mine) { source = 'mine'; raw = presets.mine; }
  else if (presets.room) { source = 'room'; raw = presets.room; }
  return { picks: normalisePicks(raw), source, has_mine: !!presets.mine, has_room: !!presets.room, state };
}

async function savePicksForUpdate(db, row, staffId, picks) {
  await ensureState(db, row, staffId);
  const clean = picks == null ? null : normalisePicks(picks);
  await db.query('UPDATE termly_evidence_state SET picks = $2, updated_at = now() WHERE report_id = $1',
    [row.id, clean == null ? null : JSON.stringify(clean)]);
  return clean;
}

async function savePreset(db, scope, id, picks, byStaffId) {
  const clean = normalisePicks(picks);
  if (scope === 'staff') {
    await db.query(`
      INSERT INTO termly_evidence_presets (scope, staff_id, config, updated_by) VALUES ('staff', $1, $2, $3)
      ON CONFLICT (staff_id) WHERE scope = 'staff'
        DO UPDATE SET config = EXCLUDED.config, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [id, JSON.stringify(clean), byStaffId]);
  } else {
    await db.query(`
      INSERT INTO termly_evidence_presets (scope, room_id, config, updated_by) VALUES ('room', $1, $2, $3)
      ON CONFLICT (room_id) WHERE scope = 'room'
        DO UPDATE SET config = EXCLUDED.config, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [id, JSON.stringify(clean), byStaffId]);
  }
  return clean;
}

// ═══════════════════════════════════════════════════════════════════════════
// Small helpers
// ═══════════════════════════════════════════════════════════════════════════
const ymd = TC.ymd;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
function shortDate(s) {           // '2026-10-14' → '14 Oct'
  if (!s) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  return m ? `${parseInt(m[3], 10)} ${MONTHS[parseInt(m[2], 10) - 1].slice(0, 3)}` : '';
}
function shortDateYear(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? `${shortDate(s)} ${m[1]}` : '';
}
function clip(text, n) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  const sp = cut.lastIndexOf(' ');
  return (sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–]+$/, '') + '…';
}
/** "Obs 14 Oct: building a tower of 6" — a starting point, never a sentence for a parent. */
function obsUseText(o) {
  const what = o.title ? clip(o.title, 70) : clip(o.text, 70);
  return `Obs ${shortDate(o.date)}: ${what}`;
}
function monthsBack(onYmd, months) {   // first day of the month (months-1) before `on`
  const d = new Date(onYmd + 'T00:00:00Z');
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - (months - 1));
  return d.toISOString().slice(0, 10);
}
function monthList(fromYmd, onYmd) {   // newest first
  const out = [];
  const d = new Date(onYmd.slice(0, 7) + '-01T00:00:00Z');
  const stop = fromYmd.slice(0, 7);
  for (let i = 0; i < 30; i++) {
    const k = d.toISOString().slice(0, 7);
    if (k < stop) break;
    out.push({ month: k, label: `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` });
    d.setUTCMonth(d.getUTCMonth() - 1);
  }
  return out;
}
const isVideo = u => /\.(mp4|webm|mov|m4v|3gp|mkv)(\?|$)/i.test(String(u || '').split('?')[0]);

// ═══════════════════════════════════════════════════════════════════════════
// Observations
// ═══════════════════════════════════════════════════════════════════════════
const OBS_SELECT = `
  SELECT o.id, o.title, o.observation_text, o.analysis, o.next_steps, o.eyfs_areas, o.created_at,
         o.photo_urls, o.observation_type, o.parental, o.planned_activity, o.linked_framework_ids,
         COALESCE(o.author_name, s.first_name || ' ' || s.last_name) AS author_name,
         (SELECT count(*) FROM observation_statements os
           WHERE os.observation_id = o.id AND COALESCE(os.framework, '') NOT IN ('leuven', 'coel'))::int AS n_os,
         (SELECT count(*) FROM observation_comments oc
           WHERE oc.observation_id = o.id AND oc.author_type = 'parent' AND oc.hidden_at IS NULL)::int AS n_parent_comments,
         (st.observation_id IS NOT NULL) AS starred
    FROM observations o
    LEFT JOIN staff s ON s.id = o.staff_id
    LEFT JOIN termly_evidence_stars st ON st.observation_id = o.id AND st.staff_id = $4
   WHERE o.child_id = $1
     AND o.created_at >= $2::date AND o.created_at < ($3::date + 1)
     AND COALESCE(o.review_status, 'published') = 'published'
     AND COALESCE(o.dsl_only, false) = false
     AND o.deleted_at IS NULL
   ORDER BY o.created_at DESC
   LIMIT 800`;

function obsItem(o) {
  const date = ymd(o.created_at);
  const photos = (Array.isArray(o.photo_urls) ? o.photo_urls : []).filter(Boolean);
  const still = photos.find(u => !isVideo(u)) || null;
  const areas = [...new Set((Array.isArray(o.eyfs_areas) ? o.eyfs_areas : [])
    .map(a => { const k = TU.areaKey(a); return k ? TU.AREA_BY_KEY[k].heading : null; }).filter(Boolean))];
  const linkedIds = Array.isArray(o.linked_framework_ids) ? o.linked_framework_ids.length : 0;
  const type = String(o.observation_type || '').toLowerCase().replace(/-/g, '_');
  const item = {
    ref: `OBS-${o.id}`, id: o.id, date, month: date ? date.slice(0, 7) : null,
    title: o.title || null,
    text: String(o.observation_text || '').trim().slice(0, 2400),
    analysis: o.analysis ? String(o.analysis).trim().slice(0, 800) : null,
    next_steps: o.next_steps ? String(o.next_steps).trim().slice(0, 600) : null,
    areas, author: o.author_name || null,
    photo: still, photo_count: photos.length,
    n_statements: Math.max(o.n_os || 0, linkedIds),
    statements: [],
    parent_comments: o.n_parent_comments || 0,
    starred: !!o.starred,
    kind: o.parental ? 'family' : (type === 'wow_moment' ? 'wow' : ((o.planned_activity || type === 'planned_activity') ? 'planned' : null)),
    link: `/ey/observation/${o.id}`,
  };
  item.use_text = obsUseText(item);
  return item;
}

/** The statements each chosen observation is linked to (max 6 each), by either linking mechanism. */
async function attachStatements(db, items, rawById) {
  if (!items.length) return;
  const ids = items.map(i => i.id);
  const byObs = new Map(ids.map(id => [id, []]));
  try {
    const { rows } = await db.query(`
      SELECT os.observation_id, fs.area, fs.statement_text
        FROM observation_statements os
        JOIN framework_statements fs ON fs.id = os.statement_id
       WHERE os.observation_id = ANY($1::int[]) AND COALESCE(os.framework, '') NOT IN ('leuven', 'coel')
       ORDER BY os.id`, [ids]);
    for (const r of rows) byObs.get(r.observation_id).push({ area: r.area, text: String(r.statement_text || '').trim() });
  } catch (_) { /* table missing on an old instance — statements are simply not listed */ }
  // The older mechanism: ids held on the observation row itself.
  const need = items.filter(i => !byObs.get(i.id).length && rawById[i.id]
    && Array.isArray(rawById[i.id].linked_framework_ids) && rawById[i.id].linked_framework_ids.length);
  if (need.length) {
    const all = [...new Set(need.flatMap(i => rawById[i.id].linked_framework_ids.map(Number).filter(Number.isInteger)))];
    try {
      const { rows } = await db.query(
        'SELECT id, area, statement_text FROM framework_statements WHERE id = ANY($1::int[])', [all]);
      const st = new Map(rows.map(r => [r.id, r]));
      for (const i of need) {
        for (const id of rawById[i.id].linked_framework_ids) {
          const r = st.get(Number(id));
          if (r) byObs.get(i.id).push({ area: r.area, text: String(r.statement_text || '').trim() });
        }
      }
    } catch (_) { /* as above */ }
  }
  for (const i of items) {
    const list = byObs.get(i.id);
    i.n_statements = Math.max(i.n_statements, list.length);
    i.statements = list.slice(0, 6);
  }
}

function chooseForMonth(all, cfg) {
  if (cfg.pick === 'starred') return all.filter(o => o.starred);
  const sorted = all.slice();
  if (cfg.pick === 'linked') {
    sorted.sort((a, b) => (b.n_statements - a.n_statements) || String(b.date).localeCompare(String(a.date)) || (b.id - a.id));
  }
  // A starred observation is always in, whichever way the rest are picked.
  const stars = sorted.filter(o => o.starred);
  const rest = sorted.filter(o => !o.starred);
  return stars.concat(rest).slice(0, Math.max(cfg.per_month, stars.length));
}

async function gatherObservations(db, child, cfg, staffId, on) {
  let from = monthsBack(on, cfg.months);
  // Never before the child joined us: an import from a previous setting is not ours to write about.
  if (child.start_date && child.start_date > from) from = child.start_date;
  const { rows } = await db.query(OBS_SELECT, [child.id, from, on, staffId]);
  const rawById = Object.fromEntries(rows.map(r => [r.id, r]));
  const all = rows.map(obsItem);
  const months = monthList(from, on).map(m => {
    const inMonth = all.filter(o => o.month === m.month);
    const items = chooseForMonth(inMonth, cfg).sort((a, b) => String(b.date).localeCompare(String(a.date)) || (b.id - a.id));
    return { month: m.month, label: m.label, total: inMonth.length, items };
  });
  const chosen = months.flatMap(m => m.items);
  await attachStatements(db, chosen, rawById);
  return {
    from, to: on, per_month: cfg.per_month, months_back: cfg.months, pick: cfg.pick,
    total_in_window: all.length, shown: chosen.length, starred_in_window: all.filter(o => o.starred).length,
    months, _all: all,
  };
}

/** Every observation in one month, for "show all" and for starring. */
async function listMonth(db, child, staffId, month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return [];
  const from = `${month}-01`;
  const d = new Date(from + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0);
  let lo = from;
  if (child.start_date && child.start_date > lo) lo = child.start_date;
  const { rows } = await db.query(OBS_SELECT, [child.id, lo, d.toISOString().slice(0, 10), staffId]);
  const items = rows.map(obsItem);
  await attachStatements(db, items, Object.fromEntries(rows.map(r => [r.id, r])));
  return items;
}

async function setStar(db, child, staffId, observationId, on) {
  const { rows } = await db.query(
    'SELECT id FROM observations WHERE id = $1 AND child_id = $2 AND deleted_at IS NULL', [observationId, child.id]);
  if (!rows.length) return null;
  if (on) {
    await db.query(`INSERT INTO termly_evidence_stars (observation_id, staff_id, child_id) VALUES ($1, $2, $3)
                    ON CONFLICT DO NOTHING`, [observationId, staffId, child.id]);
  } else {
    // A star is the person's own bookmark, not a record: taking it off removes the row.
    await db.query('DELETE FROM termly_evidence_stars WHERE observation_id = $1 AND staff_id = $2', [observationId, staffId]);
  }
  return { observation_id: observationId, starred: !!on };
}

// ═══════════════════════════════════════════════════════════════════════════
// Tracking — the last N judgements per area, side by side, and what moved
// ═══════════════════════════════════════════════════════════════════════════
const SEC_RANK = { emerging: 1, developing: 2, secure: 3 };
const SEC_LABEL = { emerging: 'Emerging', developing: 'Developing', secure: 'Secure' };

async function gatherTracking(db, child, cfg, ev) {
  let rows = [];
  try {
    ({ rows } = await db.query(`
      SELECT framework, area, range_ordinal, range_label, security, judged_on, id
        FROM child_range_judgements
       WHERE child_id = $1
       ORDER BY judged_on DESC, id DESC`, [child.id]));
  } catch (_) { rows = []; }
  const framework = rows.length ? rows[0].framework : null;
  const byArea = new Map();
  for (const r of rows) {
    if (r.framework !== framework) continue;
    const key = TU.areaKey(r.area) || r.area;
    if (!byArea.has(key)) byArea.set(key, { key, label: TU.AREA_BY_KEY[key] ? TU.AREA_BY_KEY[key].heading : r.area, snaps: [] });
    const a = byArea.get(key);
    const day = ymd(r.judged_on);
    if (a.snaps.some(s => s.judged_on === day)) continue;          // one per day, the latest
    if (a.snaps.length >= cfg.snapshots) continue;
    a.snaps.push({
      judged_on: day, range_ordinal: r.range_ordinal, range_label: r.range_label,
      security: SEC_LABEL[r.security] ? r.security : null,
      security_label: SEC_LABEL[r.security] || 'Not yet rated',
    });
  }
  const order = TU.AREAS.map(a => a.key);
  const areas = [...byArea.values()].sort((a, b) => {
    const ia = order.indexOf(a.key), ib = order.indexOf(b.key);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  }).map(a => {
    const now = a.snaps[0], was = a.snaps[1] || null;
    let moved = null, moved_text = null;
    if (was) {
      const score = s => (s.range_ordinal || 0) * 10 + (SEC_RANK[s.security] || 0);
      moved = score(now) > score(was) ? 'on' : score(now) < score(was) ? 'back' : 'same';
      const say = s => `${s.range_label || 'Range ' + s.range_ordinal}${s.security ? ', ' + s.security_label.toLowerCase() : ''}`;
      moved_text = moved === 'same' ? `No change since ${shortDate(was.judged_on)}: ${say(now)}`
        : `${say(was)} (${shortDate(was.judged_on)}) → ${say(now)} (${shortDate(now.judged_on)})`;
    }
    const nowSay = `${now.range_label || 'Range ' + now.range_ordinal}${now.security ? ', ' + now.security_label.toLowerCase() : ''}`;
    return {
      ref: `RNG-${a.key}`, area: a.label, snapshots: a.snaps, moved, moved_text,
      use_text: was && moved !== 'same'
        ? `Tracking, ${a.label}: ${nowSay} (was ${(was.range_label || 'Range ' + was.range_ordinal)}${was.security ? ', ' + was.security_label.toLowerCase() : ''} on ${shortDate(was.judged_on)})`
        : `Tracking, ${a.label}: ${nowSay}`,
    };
  });
  // The statements side: counts per area, and the statements that moved since last term began.
  const stAreas = (ev.tracker.areas || []).filter(a => a.key !== 'other').map(a => ({
    area: a.heading, total: a.total, emerging: a.emerging + a.observed, developing: a.developing,
    secure: a.secure, last_assessed: a.last_assessed,
  }));
  const moved = (ev.tracker.moved || []).slice(0, 30).map(m => ({
    ref: m.ref, area: m.area_label, statement: m.statement, status: m.status,
    status_label: TU.TRACKER_LABEL[m.status] || m.status, assessed: m.assessed,
    use_text: `Tracker ${shortDate(m.assessed)}: ${clip(m.statement, 80)} (${TU.TRACKER_LABEL[m.status] || m.status})`,
  }));
  return {
    framework, snapshots_wanted: cfg.snapshots, areas,
    statements: { areas: stAreas, moved, moved_since: ev.windows.last_term.from },
    any: areas.length > 0 || stAreas.length > 0,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Planned activities, with their results and evaluations
// ═══════════════════════════════════════════════════════════════════════════
async function gatherPlanned(db, child, ev, on) {
  const from = ev.windows.last_term.from, thisFrom = ev.windows.this_term.from;
  // To the END of this half-term, not just today: what is planned for next week belongs in the picture.
  const until = (ev.cycle && ev.cycle.closes_on && ev.cycle.closes_on > on) ? ev.cycle.closes_on : on;
  const q = (sql, params) => db.query(sql, params).catch(() => ({ rows: [] }));
  const [own, group, evals, roomPlan, weekPlans] = await Promise.all([
    q(`SELECT p.id, p.plan_date, p.status, p.slot,
              COALESCE(p.title, p.custom_title, ca.name) AS title,
              COALESCE(p.description, p.custom_notes, ca.description) AS description,
              p.happened_observation_id, ho.observation_text AS happened_text, ho.created_at AS happened_at,
              n.description AS next_step_text
         FROM planned_activities p
         LEFT JOIN curriculum_activities ca ON ca.id = p.activity_id
         LEFT JOIN next_steps n ON n.id = p.next_step_id
         LEFT JOIN observations ho ON ho.id = p.happened_observation_id AND ho.deleted_at IS NULL
        WHERE p.child_id = $1 AND p.plan_date >= $2::date AND p.plan_date <= $3::date
        ORDER BY p.plan_date DESC LIMIT 40`, [child.id, from, until]),
    q(`SELECT p.id, p.plan_date, p.slot, COALESCE(p.title, p.custom_title, ca.name) AS title
         FROM planned_activities p
         LEFT JOIN curriculum_activities ca ON ca.id = p.activity_id
        WHERE p.child_id IS NULL AND p.room_id = $1 AND p.plan_date >= $2::date AND p.plan_date <= $3::date
        ORDER BY p.plan_date DESC LIMIT 12`, [child.room_id || 0, thisFrom, on]),
    q(`SELECT e.id, e.evaluation, e.next_focus, COALESCE(e.updated_at, e.created_at) AS at,
              tp.term_name, tp.theme
         FROM termly_child_evaluations e
         LEFT JOIN term_plans tp ON tp.id = e.plan_id
        WHERE e.child_id = $1
        ORDER BY COALESCE(e.updated_at, e.created_at) DESC LIMIT 3`, [child.id]),
    q(`SELECT id, term_name, theme, evaluation, evaluated_at
         FROM term_plans
        WHERE room_id = $1 AND evaluation IS NOT NULL AND btrim(evaluation) <> ''
        ORDER BY evaluated_at DESC NULLS LAST, id DESC LIMIT 1`, [child.room_id || 0]),
    // b611's "Plan it for a week" (from a termly update's next steps): for this child, or a small group they are in.
    q(`SELECT i.id, i.kind, i.title, i.note, i.resource_card_title, i.week_commencing, i.day, i.scope,
              n.description AS next_step_text, ca.name AS activity_name
         FROM next_step_plan_items i
         LEFT JOIN next_steps n ON n.id = i.next_step_id
         LEFT JOIN curriculum_activities ca ON ca.id = i.library_activity_id
        WHERE i.removed_at IS NULL AND i.week_commencing >= ($2::date - 7)
          AND (n.child_id = $1 OR EXISTS (SELECT 1 FROM next_step_plan_item_children x WHERE x.item_id = i.id AND x.child_id = $1))
        ORDER BY i.week_commencing DESC, i.id DESC LIMIT 20`, [child.id, from]),
  ]);
  const items = own.rows.map(p => {
    const date = ymd(p.plan_date);
    const happened = !!p.happened_observation_id && p.happened_text != null;
    return {
      ref: `PA-${p.id}`, date, term: date >= thisFrom ? 'this' : 'last',
      title: p.title || 'Planned activity', description: p.description ? String(p.description).trim().slice(0, 500) : null,
      from_next_step: p.next_step_text || null,
      status: happened ? 'happened' : (p.status || 'planned'),
      result: happened ? String(p.happened_text || '').trim().slice(0, 900) : null,
      result_date: happened ? ymd(p.happened_at) : null,
      result_ref: happened ? `OBS-${p.happened_observation_id}` : null,
      use_text: `Planned activity ${shortDate(date)}: ${clip(p.title || 'activity', 60)}${happened ? ' (it happened, see obs ' + shortDate(ymd(p.happened_at)) + ')' : ''}`,
    };
  });
  // Observations written up AS a planned activity are results too, when not already linked above.
  const linked = new Set(own.rows.map(p => p.happened_observation_id).filter(Boolean));
  const results = (ev._obsAll || []).filter(o => o.kind === 'planned' && !linked.has(o.id) && o.date >= from)
    .slice(0, 12);
  const evaluations = evals.rows.filter(e => String(e.evaluation || e.next_focus || '').trim()).map(e => ({
    ref: `EVAL-${e.id}`, date: ymd(e.at), term_name: e.term_name || null, theme: e.theme || null,
    evaluation: String(e.evaluation || '').trim().slice(0, 1200) || null,
    next_focus: String(e.next_focus || '').trim().slice(0, 600) || null,
    use_text: `Evaluation${e.term_name ? ' (' + e.term_name + ')' : ''}: ${clip(e.evaluation || e.next_focus, 90)}`,
  }));
  const room = group.rows.map(p => ({ ref: `RPA-${p.id}`, date: ymd(p.plan_date), title: p.title || 'Room activity',
    use_text: `Room activity ${shortDate(ymd(p.plan_date))}: ${clip(p.title || 'activity', 60)}` }));
  const rp = roomPlan.rows[0];
  const room_evaluation = rp ? {
    ref: `TPE-${rp.id}`, term_name: rp.term_name || null, theme: rp.theme || null,
    evaluation: String(rp.evaluation).trim().slice(0, 1200), date: ymd(rp.evaluated_at),
    use_text: `Room plan evaluation${rp.term_name ? ' (' + rp.term_name + ')' : ''}: ${clip(rp.evaluation, 90)}`,
  } : null;
  const plans = weekPlans.rows.map(w => {
    const what = w.title || w.activity_name || w.resource_card_title || 'Planned activity';
    const wk = ymd(w.week_commencing);
    return {
      ref: `WP-${w.id}`, week: wk, day: w.day || null, title: what, note: w.note ? String(w.note).trim().slice(0, 400) : null,
      group: w.scope === 'group', from_next_step: w.next_step_text || null,
      use_text: `Planned for the week of ${shortDate(wk)}: ${clip(what, 60)}`,
    };
  });
  return { items, plans, results, evaluations, room, room_evaluation,
           any: !!(items.length || plans.length || results.length || evaluations.length || room.length || room_evaluation) };
}

// ═══════════════════════════════════════════════════════════════════════════
// Next steps set last term — and whether each was met
// ═══════════════════════════════════════════════════════════════════════════
const NS_OUTCOME = {
  completed: { met: true,  label: 'Met' },
  pending:   { met: false, label: 'Still working on it' },
  open:      { met: false, label: 'Still working on it' },
  planned:   { met: false, label: 'Planned, not done yet' },
  retired:   { met: null,  label: 'Set aside' },
  cancelled: { met: null,  label: 'Set aside' },
};
async function gatherNextSteps(db, child, ev) {
  const w = ev.windows.last_term;
  const prevId = ev.previous ? ev.previous.id : 0;
  let { rows } = await db.query(`
    SELECT n.id, n.description, n.status, n.created_at, n.closed_at, n.close_reason, n.evidence_note,
           n.completed_observation_id, n.source_report_id
      FROM next_steps n
     WHERE n.child_id = $1 AND ${notRemoved('n')}
       AND ((n.created_at::date BETWEEN $2::date AND $3::date) OR ($4 > 0 AND n.source_report_id = $4))
     ORDER BY n.created_at LIMIT 30`, [child.id, w.from, w.to, prevId]).catch(() => ({ rows: [] }));
  let basis = 'last_term';
  if (!rows.length) {
    // Nothing was SET last term: show what was already open when this term began.
    ({ rows } = await db.query(`
      SELECT n.id, n.description, n.status, n.created_at, n.closed_at, n.close_reason, n.evidence_note,
             n.completed_observation_id, n.source_report_id
        FROM next_steps n
       WHERE n.child_id = $1 AND n.created_at::date < $2::date AND ${notRemoved('n')}
         AND (n.status IN ('pending', 'open', 'planned') OR n.updated_at >= $3::date)
       ORDER BY n.created_at DESC LIMIT 12`, [child.id, ev.windows.this_term.from, w.from]).catch(() => ({ rows: [] })));
    basis = 'open_before_this_term';
  }
  const items = rows.map(n => {
    const o = NS_OUTCOME[n.status] || { met: null, label: String(n.status || 'recorded') };
    return {
      ref: `NS-${n.id}`, description: String(n.description || '').trim(), set_on: ymd(n.created_at),
      met: o.met, outcome: o.label, closed_on: ymd(n.closed_at),
      note: (n.evidence_note || n.close_reason) ? String(n.evidence_note || n.close_reason).trim().slice(0, 300) : null,
      use_text: `Next step from ${shortDate(ymd(n.created_at))}: ${clip(n.description, 80)} (${o.label.toLowerCase()})`,
    };
  });
  return { basis, window: w, items, met: items.filter(i => i.met === true).length,
           working: items.filter(i => i.met === false).length, any: items.length > 0 };
}

// ═══════════════════════════════════════════════════════════════════════════
// About me · from the family · attendance · milestones · wellbeing · key moments
// ═══════════════════════════════════════════════════════════════════════════
const ABOUT_FIELDS = [
  ['interests', 'Interests'], ['favourite_toys_activities', 'Favourite toys and activities'],
  ['favourite_songs_rhymes', 'Favourite songs and rhymes'], ['skills', 'What they can do'],
  ['words_they_use', 'Words they use'], ['comforts', 'What comforts them'],
  ['needs_help_with', 'Needs help with'], ['dislikes', 'Dislikes'],
];
async function gatherAboutMe(db, child) {
  let row = {};
  try {
    const { rows } = await db.query(
      'SELECT * FROM child_about_me WHERE child_id = $1 ORDER BY last_updated_at DESC NULLS LAST LIMIT 1', [child.id]);
    row = rows[0] || {};
  } catch (_) { row = {}; }
  const items = ABOUT_FIELDS.filter(([k]) => String(row[k] || '').trim()).map(([k, label]) => ({
    ref: `ABOUT-${k}`, label, text: String(row[k]).trim().slice(0, 600),
    use_text: `About me, ${label.toLowerCase()}: ${clip(row[k], 80)}`,
  }));
  let tags = [];
  try {
    const { rows } = await db.query('SELECT tag FROM child_tags WHERE child_id = $1 ORDER BY added_at DESC LIMIT 15', [child.id]);
    tags = rows.map(r => r.tag).filter(Boolean);
  } catch (_) { tags = []; }
  return { items, tags, updated_on: ymd(row.last_updated_at), any: items.length > 0 || tags.length > 0 };
}

async function gatherParentVoice(db, child, obsAll, from) {
  let comments = [];
  try {
    const { rows } = await db.query(`
      SELECT oc.id, oc.body, oc.created_at, o.id AS obs_id, o.title, o.created_at AS obs_at
        FROM observation_comments oc
        JOIN observations o ON o.id = oc.observation_id AND o.deleted_at IS NULL
       WHERE o.child_id = $1 AND oc.author_type = 'parent' AND oc.hidden_at IS NULL
         AND oc.created_at >= $2::date
       ORDER BY oc.created_at DESC LIMIT 20`, [child.id, from]);
    comments = rows.map(c => ({
      ref: `PC-${c.id}`, date: ymd(c.created_at), text: String(c.body || '').trim().slice(0, 600),
      on_observation: { id: c.obs_id, date: ymd(c.obs_at), title: c.title || null },
      use_text: `Family comment ${shortDate(ymd(c.created_at))}: "${clip(c.body, 70)}"`,
    }));
  } catch (_) { comments = []; }
  const wow = (obsAll || []).filter(o => o.kind === 'family' || o.kind === 'wow').slice(0, 12).map(o => Object.assign({}, o, {
    use_text: `${o.kind === 'family' ? 'From home' : 'Wow moment'} ${shortDate(o.date)}: ${clip(o.title || o.text, 70)}`,
  }));
  return { comments, wow, any: comments.length > 0 || wow.length > 0 };
}

/** Numbers only. The register (b194) when it holds this child's term, the older table otherwise. */
async function gatherAttendance(db, child, from, to) {
  const out = { from, to, source: null, sessions_booked: 0, attended: 0, absent: 0, late: 0, any: false };
  try {
    const { rows } = await db.query(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE upper(coalesce(code, '')) IN ('/', '\\', 'P', 'L', 'PRESENT', 'LATE'))::int AS attended,
             count(*) FILTER (WHERE coalesce(late_minutes, 0) > 0 OR upper(coalesce(code, '')) IN ('L', 'LATE'))::int AS late
        FROM attendance_register
       WHERE child_id = $1 AND date BETWEEN $2::date AND $3::date`, [child.id, from, to]);
    if (rows[0] && rows[0].total > 0) {
      Object.assign(out, { source: 'register', sessions_booked: rows[0].total, attended: rows[0].attended,
        absent: rows[0].total - rows[0].attended, late: rows[0].late, any: true });
      return out;
    }
  } catch (_) { /* fall through to the older table */ }
  try {
    const { rows } = await db.query(`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE absent IS TRUE)::int AS absent
        FROM attendance WHERE child_id = $1 AND date BETWEEN $2::date AND $3::date`, [child.id, from, to]);
    if (rows[0] && rows[0].total > 0) {
      Object.assign(out, { source: 'attendance', sessions_booked: rows[0].total,
        attended: rows[0].total - rows[0].absent, absent: rows[0].absent, any: true });
    }
  } catch (_) { /* nothing recorded */ }
  if (out.any) {
    out.use_text = `Attendance this term: came to ${out.attended} of ${out.sessions_booked} sessions (${out.absent} absent)`;
  }
  return out;
}

async function gatherMilestones(db, child, on) {
  const q = (sql, params) => db.query(sql, params).catch(() => ({ rows: [] }));
  const [fw, ph, tyc, sen, apdr] = await Promise.all([
    q(`SELECT word, date_observed FROM first_words WHERE child_id = $1 ORDER BY date_observed DESC NULLS LAST, id DESC LIMIT 60`, [child.id]),
    q(`SELECT status, count(*)::int AS n FROM phonics_tracker WHERE child_id = $1 GROUP BY status`, [child.id]),
    q(`SELECT id, status, sent_at, appointment_date, created_at FROM reports
        WHERE child_id = $1 AND report_type = 'two_year_check' ORDER BY id DESC LIMIT 1`, [child.id]),
    q(`SELECT status, graduated_approach, current_plan_number, review_date FROM sen_register
        WHERE child_id = $1 AND COALESCE(is_active, true) = true ORDER BY id DESC LIMIT 1`, [child.id]),
    q(`SELECT cycle_number, status, review_due_date FROM sen_apdr_cycles WHERE child_id = $1 ORDER BY cycle_number DESC LIMIT 1`, [child.id]),
  ]);
  const parts = [];
  if (fw.rows.length) {
    const recent = fw.rows.slice(0, 8).map(r => r.word).filter(Boolean);
    parts.push({ ref: 'MS-first-words', kind: 'first_words', label: 'First words',
      summary: `${fw.rows.length} word${fw.rows.length === 1 ? '' : 's'} recorded`, detail: recent.join(', '),
      use_text: `First words (${fw.rows.length} recorded): ${recent.slice(0, 5).join(', ')}` });
  }
  if (ph.rows.length) {
    const n = k => (ph.rows.find(r => r.status === k) || {}).n || 0;
    const known = n('secure') + n('mastered'), learning = n('recognising') + n('introduced');
    parts.push({ ref: 'MS-phonics', kind: 'phonics', label: 'Phonics',
      summary: `${known} sound${known === 1 ? '' : 's'} secure, ${learning} being learned`, detail: null,
      use_text: `Phonics: ${known} sounds secure, ${learning} being learned` });
  }
  const age = TU.ageInMonths(child.date_of_birth, on);
  if (tyc.rows.length) {
    const t = tyc.rows[0];
    const done = t.status === 'sent';
    parts.push({ ref: 'MS-two-year-check', kind: 'two_year_check', label: 'Two-year check',
      summary: done ? `Shared with the family on ${shortDateYear(ymd(t.sent_at))}` : 'Started, not yet shared with the family',
      detail: t.appointment_date ? `Health visitor review: ${shortDateYear(ymd(t.appointment_date))}` : null,
      use_text: done ? `Two-year check shared ${shortDateYear(ymd(t.sent_at))}` : 'Two-year check in progress' });
  } else if (age != null && age >= 24 && age < 36) {
    parts.push({ ref: 'MS-two-year-check', kind: 'two_year_check', label: 'Two-year check',
      summary: 'Not started yet (the check is done between 2 and 3)', detail: null, use_text: 'Two-year check not yet done' });
  }
  if (sen.rows.length) {
    const s = sen.rows[0];
    const bits = [s.graduated_approach || s.status || 'On the SEN register'];
    if (s.current_plan_number) bits.push(`plan ${s.current_plan_number}`);
    if (apdr.rows.length) bits.push(`assess-plan-do-review cycle ${apdr.rows[0].cycle_number}${apdr.rows[0].status ? ' (' + apdr.rows[0].status + ')' : ''}`);
    let stage = null;
    try {
      const paths = await require('./pathways').childPathways(db, child.id);
      const open = paths[0];
      if (open) {
        const next = (open.stages || []).find(st => !['done', 'completed', 'skipped'].includes(String(st.effective_status || st.status)));
        stage = `${open.template_label}${next ? ': at "' + next.title + '"' : ''}`;
      }
    } catch (_) { stage = null; }
    const review = ymd(s.review_date) || (apdr.rows[0] && ymd(apdr.rows[0].review_due_date));
    parts.push({ ref: 'MS-sen', kind: 'sen', label: 'SEN support',
      summary: bits.join(', '), detail: [stage, review ? `Next review: ${shortDateYear(review)}` : null].filter(Boolean).join(' · ') || null,
      use_text: `SEN support: ${bits.join(', ')}` });
  }
  return { items: parts, any: parts.length > 0 };
}

async function gatherWellbeing(db, child, from) {
  let rows = [];
  try {
    ({ rows } = await db.query(`
      SELECT o.id, o.created_at, fs.area, fs.statement_text
        FROM observation_statements os
        JOIN observations o ON o.id = os.observation_id AND o.deleted_at IS NULL
        JOIN framework_statements fs ON fs.id = os.statement_id
       WHERE o.child_id = $1 AND os.framework = 'leuven' AND o.created_at >= $2::date
         AND COALESCE(o.dsl_only, false) = false
       ORDER BY o.created_at DESC LIMIT 60`, [child.id, from]));
  } catch (_) { rows = []; }
  const readings = rows.map(r => {
    const m = /Level\s*(\d)/i.exec(String(r.statement_text || ''));
    const words = String(r.statement_text || '').replace(/^Level\s*\d\s*[—–-]\s*/i, '').split(':')[0].trim();
    return { ref: `LV-${r.id}-${String(r.area || '').toLowerCase()}`, obs_id: r.id, date: ymd(r.created_at),
      scale: r.area, level: m ? parseInt(m[1], 10) : null, words,
      use_text: `${r.area} ${shortDate(ymd(r.created_at))}: level ${m ? m[1] : '?'} of 5 (${words.toLowerCase()})` };
  });
  const scales = ['Wellbeing', 'Involvement'].map(sc => {
    const rs = readings.filter(r => r.scale === sc && r.level);
    return { scale: sc, count: rs.length, latest: rs[0] ? rs[0].level : null,
      average: rs.length ? Math.round((rs.reduce((t, r) => t + r.level, 0) / rs.length) * 10) / 10 : null };
  });
  return { readings: readings.slice(0, 20), scales, any: readings.length > 0 };
}

async function gatherKeyMoments(db, child, on) {
  const q = (sql, params) => db.query(sql, params).catch(() => ({ rows: [] }));
  const [sip, sir, moves] = await Promise.all([
    q(`SELECT id, sessions, notes, created_at, is_active FROM settling_in_plans WHERE child_id = $1 ORDER BY id DESC LIMIT 1`, [child.id]),
    q(`SELECT id, created_at, sent_at FROM reports WHERE child_id = $1 AND report_type = 'settling_in' ORDER BY id DESC LIMIT 1`, [child.id]),
    q(`SELECT m.id, m.moved_on, fr.name AS from_room, tr.name AS to_room
         FROM child_room_moves m LEFT JOIN rooms fr ON fr.id = m.from_room_id LEFT JOIN rooms tr ON tr.id = m.to_room_id
        WHERE m.child_id = $1 ORDER BY m.moved_on DESC LIMIT 6`, [child.id]),
  ]);
  const items = [];
  if (child.start_date) {
    items.push({ ref: 'KM-start', date: child.start_date, label: 'Started with us',
      text: `Started on ${shortDateYear(child.start_date)}`, use_text: `Started with us on ${shortDateYear(child.start_date)}` });
  }
  if (sip.rows.length) {
    const s = sip.rows[0];
    const n = Array.isArray(s.sessions) ? s.sessions.length : 0;
    items.push({ ref: `KM-settle-${s.id}`, date: ymd(s.created_at), label: 'Settling in',
      text: `${n} settling-in session${n === 1 ? '' : 's'} planned${s.notes ? '. ' + String(s.notes).trim().slice(0, 400) : ''}`,
      use_text: `Settling in: ${n} session${n === 1 ? '' : 's'}${s.notes ? ', ' + clip(s.notes, 70) : ''}` });
  }
  if (sir.rows.length) {
    const r = sir.rows[0];
    items.push({ ref: `KM-settle-report-${r.id}`, date: ymd(r.sent_at || r.created_at), label: 'Settling-in report',
      text: `Settling-in report written ${shortDateYear(ymd(r.sent_at || r.created_at))}`,
      use_text: `Settling-in report ${shortDateYear(ymd(r.sent_at || r.created_at))}` });
  }
  for (const m of moves.rows) {
    const d = ymd(m.moved_on);
    items.push({ ref: `KM-move-${m.id}`, date: d, label: 'Room move',
      text: `Moved ${m.from_room ? 'from ' + m.from_room + ' ' : ''}to ${m.to_room || 'a new room'} on ${shortDateYear(d)}`,
      use_text: `Moved to ${m.to_room || 'a new room'} on ${shortDateYear(d)}` });
  }
  items.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  return { items, any: items.length > 0 };
}

// ═══════════════════════════════════════════════════════════════════════════
// gather() — everything ticked, for one termly update
// ═══════════════════════════════════════════════════════════════════════════
/**
 * @param {object} db
 * @param {object} row     the termly update (reports row + child columns, from loadUpdate)
 * @param {object} picks   normalised picks
 * @param {number} staffId whose stars to read
 * @param {object} [opts]  { on: 'YYYY-MM-DD' }
 */
async function gather(db, row, picks, staffId, opts = {}) {
  const on = ymd(opts.on) || ymd(new Date());
  const { cycles } = await TC.loadCycles(db);
  const cycle = TC.cycleByKey(cycles, row.cycle_key) || TC.currentCycle(cycles, on);
  if (!cycle) throw new Error('No termly-update cycle covers this date — the school term calendar does not reach it.');
  const ev = await TU.gatherEvidence(db, row.child_id, cycle, { on });
  const child = Object.assign({}, ev.child, { id: row.child_id });

  const groups = {};
  const obsCfg = picks.observations;
  // Observations are read even when unticked: "from the family" and planned-activity results come out of them.
  const obs = await gatherObservations(db, child, obsCfg, staffId, on);
  ev._obsAll = obs._all;
  if (obsCfg.on) { const o = Object.assign({}, obs); delete o._all; groups.observations = o; }
  if (picks.tracking.on)     groups.tracking = await gatherTracking(db, child, picks.tracking, ev);
  if (picks.planned.on)      groups.planned = await gatherPlanned(db, child, ev, on);
  if (picks.next_steps.on)   groups.next_steps = await gatherNextSteps(db, child, ev);
  if (picks.about_me.on)     groups.about_me = await gatherAboutMe(db, child);
  if (picks.parent_voice.on) groups.parent_voice = await gatherParentVoice(db, child, obs._all, obs.from);
  if (picks.attendance.on)   groups.attendance = await gatherAttendance(db, child, ev.windows.this_term.from, on);
  if (picks.milestones.on)   groups.milestones = await gatherMilestones(db, child, on);
  if (picks.wellbeing.on)    groups.wellbeing = await gatherWellbeing(db, child, obs.from);
  if (picks.key_moments.on)  groups.key_moments = await gatherKeyMoments(db, child, on);

  return {
    on,
    cycle: { key: cycle.key, label: cycle.label },
    windows: ev.windows,
    child: { id: child.id, known_as: child.known_as, name: child.name, age_months: child.age_months,
             room_name: child.room_name, start_date: child.start_date },
    keyperson: ev.keyperson,
    labels: GROUPS,
    groups,
    item_count: countItems(groups),
  };
}

/** How many separate pieces of evidence the payload put in front of the person. */
function countItems(groups) {
  let n = 0;
  const g = groups || {};
  if (g.observations) n += g.observations.shown;
  if (g.tracking) n += g.tracking.areas.length + g.tracking.statements.moved.length;
  if (g.planned) n += g.planned.items.length + (g.planned.plans || []).length + g.planned.results.length + g.planned.evaluations.length
    + g.planned.room.length + (g.planned.room_evaluation ? 1 : 0);
  if (g.next_steps) n += g.next_steps.items.length;
  if (g.about_me) n += g.about_me.items.length;
  if (g.parent_voice) n += g.parent_voice.comments.length + g.parent_voice.wow.length;
  if (g.attendance && g.attendance.any) n += 1;
  if (g.milestones) n += g.milestones.items.length;
  if (g.wellbeing) n += g.wellbeing.readings.length;
  if (g.key_moments) n += g.key_moments.items.length;
  return n;
}

// ═══════════════════════════════════════════════════════════════════════════
// Events — counts only
// ═══════════════════════════════════════════════════════════════════════════
const EVENT_KINDS = new Set(['shown', 'viewed', 'used', 'suggest_asked', 'suggest_inserted', 'suggest_edited', 'suggest_blocked']);
const REF_OK = /^[A-Z]{2,6}-[A-Za-z0-9_-]{1,60}$/;

async function logEvent(db, row, staffId, kind, extra = {}) {
  if (!EVENT_KINDS.has(kind)) return false;
  const ref = extra.ref && REF_OK.test(String(extra.ref)) ? String(extra.ref) : null;
  const section = extra.section ? String(extra.section).slice(0, 60) : null;
  try {
    if (kind === 'viewed') {
      if (!ref) return false;
      // One row per person per item, however many times it scrolls past.
      await db.query(`
        INSERT INTO termly_evidence_events (report_id, child_id, staff_id, kind, ref)
        SELECT $1, $2, $3, 'viewed', $4
         WHERE NOT EXISTS (SELECT 1 FROM termly_evidence_events
                            WHERE report_id = $1 AND staff_id = $3 AND kind = 'viewed' AND ref = $4)`,
        [row.id, row.child_id, staffId, ref]);
      return true;
    }
    await db.query(`
      INSERT INTO termly_evidence_events (report_id, child_id, staff_id, kind, ref, section, n)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [row.id, row.child_id, staffId, kind, ref, section, Number.isInteger(extra.n) ? extra.n : null]);
    return true;
  } catch (e) {
    console.error('[b688] event not recorded:', e.message);
    return false;
  }
}

/** { report_id: { shown, viewed, used, suggest_asked, suggest_inserted, suggest_edited, writers } } */
async function usageFor(db, reportIds) {
  const out = {};
  const ids = (reportIds || []).filter(Number.isInteger);
  if (!ids.length) return out;
  const { rows } = await db.query(`
    SELECT report_id,
           COALESCE(max(n) FILTER (WHERE kind = 'shown'), 0)::int                    AS shown,
           count(DISTINCT ref) FILTER (WHERE kind = 'viewed')::int                   AS viewed,
           count(*) FILTER (WHERE kind = 'used')::int                                AS used,
           count(*) FILTER (WHERE kind = 'suggest_asked')::int                       AS suggest_asked,
           count(*) FILTER (WHERE kind = 'suggest_inserted')::int                    AS suggest_inserted,
           count(*) FILTER (WHERE kind = 'suggest_edited')::int                      AS suggest_edited,
           count(DISTINCT staff_id)::int                                             AS people
      FROM termly_evidence_events
     WHERE report_id = ANY($1::int[])
     GROUP BY report_id`, [ids]);
  for (const r of rows) out[r.report_id] = r;
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// Suggest wording — off by default, the person's own words first, edit before saving
// ═══════════════════════════════════════════════════════════════════════════
const MIN_OWN_WORDS = 12;      // "a section the person has already started"
const MIN_CHANGED_WORDS = 3;   // how different a saved section must be from the suggestion
const words = s => String(s || '').toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean);

/** How many words differ between two texts (as bags of words, both directions). */
function wordsChanged(a, b) {
  const bag = new Map();
  for (const w of words(a)) bag.set(w, (bag.get(w) || 0) + 1);
  let extra = 0;
  for (const w of words(b)) {
    const n = bag.get(w) || 0;
    if (n > 0) bag.set(w, n - 1); else extra++;
  }
  let missing = 0;
  for (const n of bag.values()) missing += n;
  return extra + missing;
}

const SUGGEST_SYSTEM = [
  'You help a key person at a UK day nursery tidy the wording of ONE paragraph they have written for a child\'s family.',
  'Keep every fact they wrote. Add nothing that is not in their paragraph or in the notes they chose.',
  'Do not add praise, judgements, ages, levels or framework words that they did not write.',
  'Never guess whether the child is a boy or a girl: use "he" or "she" only if the key person did, otherwise use the child\'s name or "they".',
  'Warm, plain UK English, the way a practitioner would say it to a parent. Short sentences.',
  'About the same length as theirs: never more than a quarter longer.',
  'Return only the paragraph. No heading, no list, no notes, no quotation marks around it.',
].join(' ');

/** Text for the refs the person "used" in this section — resolved here, for THIS child only. */
async function resolveRefs(db, childId, refs) {
  const ids = kind => [...new Set((refs || []).map(r => new RegExp(`^${kind}-(\\d+)$`).exec(String(r)))
    .filter(Boolean).map(m => parseInt(m[1], 10)))].slice(0, 8);
  const lines = [];
  const obsIds = ids('OBS'), nsIds = ids('NS');
  if (obsIds.length) {
    const { rows } = await db.query(`
      SELECT id, created_at, title, observation_text FROM observations
       WHERE id = ANY($1::int[]) AND child_id = $2 AND deleted_at IS NULL
         AND COALESCE(dsl_only, false) = false`, [obsIds, childId]);
    for (const o of rows) lines.push(`- Observation ${shortDate(ymd(o.created_at))}: ${clip((o.title ? o.title + '. ' : '') + (o.observation_text || ''), 360)}`);
  }
  if (nsIds.length) {
    const { rows } = await db.query(
      'SELECT id, description, status FROM next_steps WHERE id = ANY($1::int[]) AND child_id = $2', [nsIds, childId]);
    for (const n of rows) lines.push(`- Next step (${(NS_OUTCOME[n.status] || { label: n.status }).label}): ${clip(n.description, 200)}`);
  }
  return lines;
}

/**
 * @returns {Promise<{ok:true, suggestion:string, model:string}|{ok:false, status:number, error:string}>}
 */
async function suggestWording(db, row, staffId, { section, text, refs, heading, generate }) {
  if (!(await suggestEnabled(db))) {
    return { ok: false, status: 403, error: 'Suggest wording is switched off. A manager can turn it on in Roost.' };
  }
  const own = String(text || '').trim();
  if (words(own).length < MIN_OWN_WORDS) {
    return { ok: false, status: 422, error: `Write this section in your own words first (at least ${MIN_OWN_WORDS} words). Wren only suggests wording for something you have started.` };
  }
  if (own.length > 6000) return { ok: false, status: 422, error: 'This section is too long to suggest wording for.' };
  const notes = await resolveRefs(db, row.child_id, refs);
  const prompt = [
    `Section of the termly update: ${heading || section}.`,
    '',
    'What the key person wrote:',
    own,
    '',
    notes.length ? 'Notes they chose to write from (their own records):\n' + notes.join('\n') : 'They chose no notes. Work only from their paragraph.',
    '',
    'Suggest a clearer wording of their paragraph.',
  ].join('\n');

  let out, modelName;
  try {
    const ai = require('./ai-models');
    modelName = ai.model('default');
    const gen = generate || require('./sovereign-model').generate;   // private / Tailscale hosts only; num_ctx set there
    out = await gen({ model: modelName, system: SUGGEST_SYSTEM, prompt, temperature: 0.3,
                      numPredict: Math.min(900, Math.max(200, Math.round(words(own).length * 2.2))), timeoutMs: 120000 });
  } catch (e) {
    return { ok: false, status: 503, error: 'The nursery\'s own model could not be reached, so there is no suggestion. Your words are unchanged.' };
  }
  const suggestion = String(out || '').replace(/^\s*["“]|["”]\s*$/g, '').trim();
  if (!suggestion) return { ok: false, status: 503, error: 'No suggestion came back. Your words are unchanged.' };

  await ensureState(db, row, staffId);
  await db.query(`
    UPDATE termly_evidence_state
       SET pending_suggestions = pending_suggestions || jsonb_build_object($2::text,
             jsonb_build_object('text', $3::text, 'staff_id', $4::int, 'at', now(), 'inserted', false)),
           updated_at = now()
     WHERE report_id = $1`, [row.id, section, suggestion, staffId]);
  await logEvent(db, row, staffId, 'suggest_asked', { section });
  return { ok: true, suggestion, model: modelName };
}

/** The person tapped "Put it in my section": from now on a save must differ from it. */
async function markSuggestionInserted(db, row, staffId, section) {
  const { rows } = await db.query('SELECT pending_suggestions FROM termly_evidence_state WHERE report_id = $1', [row.id]);
  const pend = rows[0] && rows[0].pending_suggestions;
  if (!pend || !pend[section]) return false;
  await db.query(`
    UPDATE termly_evidence_state
       SET pending_suggestions = jsonb_set(pending_suggestions, ARRAY[$2::text, 'inserted'], 'true'::jsonb),
           updated_at = now()
     WHERE report_id = $1`, [row.id, section]);
  await logEvent(db, row, staffId, 'suggest_inserted', { section });
  return true;
}

/**
 * Called by PUT /api/termly-update/:id before it stores anything.
 * A section that still holds a suggestion the person put in and has not changed is refused.
 * @returns {Promise<string[]>} the section keys that are blocked ([] = save may go ahead)
 */
async function uneditedSuggestions(db, row, staffId, incomingSections) {
  if (!incomingSections || typeof incomingSections !== 'object') return [];
  let pend;
  try {
    const { rows } = await db.query('SELECT pending_suggestions FROM termly_evidence_state WHERE report_id = $1', [row.id]);
    pend = rows[0] && rows[0].pending_suggestions;
  } catch (_) { return []; }       // b688's tables absent — nothing to enforce
  if (!pend || !Object.keys(pend).length) return [];
  const blocked = [], cleared = [];
  for (const key of Object.keys(incomingSections)) {
    const p = pend[key];
    if (!p || !p.text) continue;
    const body = String(incomingSections[key] == null ? '' : incomingSections[key]);
    if (!p.inserted) continue;                                   // asked for, never put in: nothing to hold
    if (!body.trim()) { cleared.push([key, false]); continue; }   // section emptied
    if (wordsChanged(body, p.text) < MIN_CHANGED_WORDS) blocked.push(key);
    else cleared.push([key, true]);
  }
  for (const key of blocked) await logEvent(db, row, staffId, 'suggest_blocked', { section: key });
  for (const [key, edited] of cleared) {
    await db.query('UPDATE termly_evidence_state SET pending_suggestions = pending_suggestions - $2::text, updated_at = now() WHERE report_id = $1',
      [row.id, key]);
    if (edited) await logEvent(db, row, staffId, 'suggest_edited', { section: key });
  }
  return blocked;
}

module.exports = {
  GROUPS, GROUP_KEYS, DEFAULT_PICKS, PICK_MODES, MIN_OWN_WORDS, MIN_CHANGED_WORDS,
  normalisePicks, resolvePicks, savePicksForUpdate, savePreset, loadPresets, ensureState,
  aiDraftDefault, suggestEnabled, getSetting, truthy,
  gather, listMonth, setStar, countItems,
  logEvent, usageFor,
  suggestWording, markSuggestionInserted, uneditedSuggestions, wordsChanged,
  shortDate, clip,
};
