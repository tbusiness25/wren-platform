'use strict';
const { sessionise, IDLE_CAP_S } = require('./screen-time');
const { AREAS_IN_DETAIL: AREAS, areaInDetail: areaForPath } = require('./staff-activity-areas');

const MIN_PEOPLE = 4, CELL_PEOPLE = 4, SPOT_TIMES = 8;
const QUICK_S = 40, HUNT_SCREENS = 4, LEAVE_S = 5, SESSION_GAP_MS = 10 * 60000;

const LIMITS = [
  'Time in Wren is not work. Most of the job happens away from a screen, with the children.',
  'A tablet left open on a shared stand counts for whoever is signed in, and only for five minutes after the last touch.',
  'Fast is not better. A long observation can be the best one of the week.',
  'It cannot see paper, phone calls or talking to a parent at the door.',
  'Small numbers wobble. One busy week changes everything on this page.',
];

// ── screens in plain words ────────────────────────────────────────────────────────────────────────────────────────
const NAMES = {
  '/ey/home': 'Nest home', '/ey/more': 'Nest More page', '/ey/child/N': 'a child\'s page', '/ey/diary/entry': 'the diary entry form', '/ey/diary': 'the diary',
  '/ey/nest/diary.html': 'the diary', '/ey/observation/new': 'the observation form', '/ey/observation/N': 'one observation', '/ey/nest/observations.html': 'the observations list',
  '/ey/nest/register.html': 'the register', '/ey/register': 'the register', '/ey/cot-cam': 'the cot camera', '/ey/messages': 'messages', '/ey/sleep-chart': 'the sleep chart',
  '/ey/room-headcount': 'the room headcount', '/ey/settings': 'Nest settings', '/ey/medicine/new': 'the medicine form', '/ey/nest/nursery-email.html': 'the nursery email', '/ey/nursery-inbox.html': 'the nursery email',
  '/ey/nest/reports.html': 'reports', '/ey/risk-assessments': 'risk assessments', '/ey/door': 'the door', '/ey/nest/kitchen.html': 'the kitchen', '/ey/deep-dive': 'the weekly deep dive',
  '/ey/nest/records.html': 'records', '/ey/listen': 'the reading corner', '/ey/nest/activities.html': 'activities', '/admin/cockpit': 'the Cockpit', '/admin/cockpit/mylist': 'my list',
  '/admin/communications': 'communications', '/roost/admissions.html': 'admissions', '/roost/inbox.html': 'the inbox', '/roost/people.html': 'people', '/roost/money.html': 'money',
  '/roost/training.html': 'training', '/roost/learning.html': 'learning', '/admin/staff': 'the staff section', '/admin/staff/list': 'the staff list', '/child-profile.html': 'a child\'s record', '/admin/dashboard': 'the dashboard',
};
const HUB = /^\/(ey\/(home|more|child\/N)?|admin\/(cockpit|dashboard|staff)?|roost\/(people|money|learning|admissions)\.html|today\.html|child-profile\.html|login[^/]*)?$/;
const JOB = /\/(new|entry|edit|add|create|write)\b|\/ey\/nest\/register\.html$|\/ey\/register$|\/ey\/room-headcount$/;
// a button's own words are shown only when they are one of these: anything else on a button could be a child's name
const SAFE_LABEL = /^(save|save entry|save and close|save draft|done|submit|send|publish|finish|log|start|stop|confirm|cancel|close|sign in|sign out|select all|all|wet|soiled|dry|asleep|awake|refresh|try again|search|filter|open|edit|delete|today|yesterday)$/i;
const _screens = new Map();
/** '/ey/child/123?x=1' → { key: '/ey/child/N', name: "a child's page", hub, job, area }. No id is kept. */
function screenOf(path) {
  const raw = String(path || '');
  if (_screens.has(raw)) return _screens.get(raw);
  const key = raw.split(/[?#]/)[0].replace(/\/[0-9a-f]{8}-[0-9a-f-]{20,}/gi, '/N').replace(/\/\d+(?=\/|$)/g, '/N').replace(/(.)\/$/, '$1') || '/';
  const parts = key.replace(/\.html$/, '').split('/').filter(x => x && x !== 'N').map(x => x.replace(/[-_]+/g, ' '));
  let last = parts.pop() || 'home';
  if (/^(new|edit|entry|add|create|write)$/.test(last) && parts.length) last = `the ${parts.pop()} form`;
  const s = { key, name: NAMES[key] || last, hub: HUB.test(key), job: JOB.test(key), area: areaForPath(raw) };
  if (_screens.size < 5000) _screens.set(raw, s);
  return s;
}

// ── small helpers ─────────────────────────────────────────────────────────────────────────────────────────────────
const quant = (list, q) => { if (!list.length) return null; const a = [...list].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(q * a.length))]; };
const r1 = (x) => Math.round(x * 10) / 10;
const mins = (s) => (s < 90 ? 'about a minute' : `${Math.round(s / 60)} minutes`);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Groups too small to show are put together; if they are still too small they join the smallest group that is shown.
 * groups: [{ key, name, ids:Set }]. Returns the same shape, every one with at least MIN_PEOPLE, or [] when that would leave one.
 */
function foldSmall(groups, min = MIN_PEOPLE) {
  const shown = groups.filter(g => g.ids.size >= min).map(g => ({ ...g, ids: new Set(g.ids) })).sort((a, b) => b.ids.size - a.ids.size);
  const small = groups.filter(g => g.ids.size && g.ids.size < min);
  if (small.length) {
    const rest = new Set(small.flatMap(g => [...g.ids]));
    if (rest.size >= min) shown.push({ key: 'rest', name: 'Everybody else', ids: rest });
    else if (shown.length) { const g = shown[shown.length - 1]; rest.forEach(i => g.ids.add(i)); g.name += ' and others'; }
  }
  return shown.length > 1 ? shown : [];
}

/** Events in, one row per stay on one screen: { who, s (screen), start, end, seconds, taps, left_s, saved }. PURE. */
function visitsOf(events) {
  const out = [];
  let v = null;
  const close = () => { if (v) out.push(v); v = null; };
  for (const e of events) {
    if (v && (v.who !== e.actor_id || e.at - v.end > IDLE_CAP_S * 1000)) close();
    if (e.action === 'create' || e.action === 'update') { if (v) v.saved = true; continue; }
    if (e.action === 'session_end') { if (v) { if (v.views === 1 && v.fresh) v.left_s = e.dur_s; v.end = e.at; } close(); continue; }
    const s = screenOf(e.page);
    // a click or "still here" carries the address of the document, which in the one-page parts of Wren is the page that
    // was opened first: only a page view moves somebody to another screen
    if (e.action === 'page_view' && (!v || v.s.key !== s.key)) { const fresh = !v; close(); v = { who: e.actor_id, s, start: e.at, end: e.at, seconds: 0, taps: [], views: 1, fresh, left_s: null, saved: false, h: e.h, dow: e.dow }; }
    else if (!v) v = { who: e.actor_id, s, start: e.at, end: e.at, seconds: 0, taps: [], views: 0, fresh: false, left_s: null, saved: false, h: e.h, dow: e.dow };
    else if (e.action === 'page_view') v.views++;
    if (e.action === 'click') v.taps.push({ label: e.label, at: e.at });
    v.seconds += e.seconds || 0; v.end = Math.max(v.end, e.at);
  }
  close();
  return out;
}

/**
 * Where Wren slows people down. PURE. visits: from visitsOf(); before: the same for the period before.
 * Every spot has been hit by MIN_PEOPLE different people, SPOT_TIMES times or more: one person who gets lost needs a
 * hand, not a line on a page.
 */
function slowSpots(visits, before = []) {
  const spots = new Map();
  const hit = (kind, key, info, who) => { const k = kind + '|' + key, s = spots.get(k) || spots.set(k, { kind, ...info, times: 0, who: new Set() }).get(k); s.times++; s.who.add(who); };
  // sessions: one person's visits with no gap over ten minutes
  const sessions = []; let cur = null;
  for (const v of visits) { if (!cur || cur[0].who !== v.who || v.start - cur[cur.length - 1].end > SESSION_GAP_MS) sessions.push(cur = []); cur.push(v); }

  for (const s of sessions) {
    // hunting: four or more different screens, each left quickly with nothing saved, before the one they stay on
    let run = [];
    for (const v of s) {
      if (v.s.hub) continue;
      if (v.seconds <= QUICK_S && !v.saved) { if (!run.some(x => x.s.key === v.s.key)) run.push(v); continue; }
      if (run.length >= HUNT_SCREENS && !run.some(x => x.s.key === v.s.key)) hit('hunt', v.s.key, { screen: v.s, tried: [] }, v.who);
      run = [];
    }
    // the same screen again and again with the same other one in between: A B A B A
    for (let i = 0; i + 4 < s.length;) {
      const [a, b] = [s[i].s.key, s[i + 1].s.key];
      let n = i; while (n + 2 < s.length && s[n + 2].s.key === s[n].s.key) n++;
      const len = n + 2 - i;
      if (a !== b && len >= 5) {
        const pair = [s[i].s, s[i + 1].s].sort((x, y) => (x.hub === y.hub ? (x.key < y.key ? -1 : 1) : x.hub ? 1 : -1));
        if (!pair[0].hub) hit('back_and_forth', pair.map(p => p.key).join('~'), { screen: pair[0], other: pair[1] }, s[i].who);
        i += len - 1;
      } else i++;
    }
  }
  // the same button pressed three times or more in a row, where that button is normally pressed once
  const uses = new Map();
  for (const v of visits) {
    for (let i = 0; i < v.taps.length;) {
      let n = i + 1; while (n < v.taps.length && v.taps[n].label === v.taps[i].label && v.taps[n].at - v.taps[n - 1].at <= 15000) n++;
      const label = v.taps[i].label;
      if (label && !/^[\d\s+\-−–×<>‹›←→▲▼.,:]*$|^(next|back|previous|add|more|plus|minus|up|down|in|out)\b/i.test(label)) {
        const k = v.s.key + '|' + label, u = uses.get(k) || uses.set(k, { s: v.s, label, once: 0, again: [] }).get(k);
        if (n - i >= 3) u.again.push(v.who); else u.once++;
      }
      i = n;
    }
  }
  for (const u of uses.values()) if (u.again.length && u.again.length / (u.again.length + u.once) <= 0.3) u.again.forEach(w => hit('press_again', u.s.key + '|' + (SAFE_LABEL.test(u.label) ? u.label.toLowerCase() : ''), { screen: u.s, label: SAFE_LABEL.test(u.label) ? u.label : null }, w));
  // opened and closed within five seconds: the wrong page, or a page that shows nothing useful at first sight
  const opens = new Map();
  for (const v of visits) if (!v.s.hub) { const o = opens.get(v.s.key) || opens.set(v.s.key, { s: v.s, n: 0, quick: [] }).get(v.s.key); o.n++; if (v.left_s != null && v.left_s <= LEAVE_S) o.quick.push(v.who); }
  for (const o of opens.values()) if (o.quick.length / o.n >= 0.35) o.quick.forEach(w => hit('wrong_turn', o.s.key, { screen: o.s, of: o.n }, w));
  // a job that now takes longer than it did
  const jobs = jobTimes(visits), was = new Map(jobTimes(before).map(j => [j.key, j]));
  for (const j of jobs) {
    const w = was.get(j.key);
    if (w && w.times >= 10 && j.times >= 10 && j.usual_s >= 60 && j.usual_s >= w.usual_s * 1.4) spots.set('slower|' + j.key, { kind: 'slower', screen: j.screen, times: j.times, who: { size: j.people }, now_s: j.usual_s, was_s: w.usual_s });
  }

  const say = {
    hunt: s => [`People try four or more screens before they find ${s.screen.name}`, 'Put a shortcut to it on the home page, or tell the team where it lives.'],
    back_and_forth: s => [s.other.hub ? `Between one visit to ${s.screen.name} and the next, people go back to ${s.other.name}` : `People go back and forth between ${s.screen.name} and ${s.other.name}`,
      s.other.hub ? 'A "save and do the next one" button would save the trip.' : 'Whatever they are looking up on one could be shown on the other.'],
    press_again: s => [`${s.label ? `The "${cap(s.label.toLowerCase())}" button` : 'A button'} on ${s.screen.name} gets pressed three times or more in a row`,
      'If it is the same thing for several children, one button for the whole group would save it. If nothing seems to happen when it is pressed, it may be slow. Watch somebody do it once.'],
    wrong_turn: s => [`${cap(s.screen.name)} is often opened and closed within five seconds (${s.times} of ${s.of} times)`, 'The name on the button may promise something else. Ask two people what they expected.'],
    slower: s => [`${cap(s.screen.name)} usually takes ${mins(s.now_s)} now; it was ${mins(s.was_s)}`, 'Find out what changed: a new question on the form, slow wifi, or simply better writing.'],
  };
  return [...spots.values()].filter(s => s.who.size >= MIN_PEOPLE && s.times >= SPOT_TIMES)
    .sort((a, b) => b.who.size * b.times - a.who.size * a.times)
    .map(s => { const [text, step] = say[s.kind](s); return { kind: s.kind, screen: s.screen.name, area: s.screen.area, people: s.who.size, times: s.times, text, try: step }; });
}

/** How long the form-filling screens take: usual, and what one in four takes longer than. PURE. */
function jobTimes(visits) {
  const by = new Map();
  for (const v of visits) if (v.s.job && v.seconds >= 10) { const j = by.get(v.s.name) || by.set(v.s.name, { screen: v.s, all: [], who: new Set() }).get(v.s.name); j.all.push(v.seconds); j.who.add(v.who); }
  return [...by.entries()].filter(([, j]) => j.who.size >= MIN_PEOPLE && j.all.length >= SPOT_TIMES)
    .map(([key, j]) => ({ key, screen: j.screen, times: j.all.length, people: j.who.size, usual_s: quant(j.all, 0.5), long_s: quant(j.all, 0.75), hours: r1(j.all.reduce((a, x) => a + x, 0) / 3600) }))
    .sort((a, b) => b.hours - a.hours);
}

/**
 * Everything on the page that comes from the beacons. PURE: rows in, nothing about any one person out.
 *   now, before: [{ actor_id, action, page, label, dur_s, occurred_at, d, dow, h, m }] by person then time (London d/dow/h/m)
 *   people: [{ id, room, role }], ctx: { days, open: '07:30', close: '18:15', closed:Set }
 */
function analyse(now, before, people, ctx) {
  const prep = (rows) => {
    const ui = rows.filter(r => r.action !== 'create' && r.action !== 'update');
    const extra = new Map(ui.map(r => [r, null]));
    const s = sessionise(ui); let i = 0;
    // sessionise drops twin page views; walk both lists together to give each kept event its London hour and dur_s
    for (const r of ui) { const x = s[i]; if (x && x.actor_id === r.actor_id && x.action === r.action && x.at === new Date(r.occurred_at).getTime()) { Object.assign(x, { dur_s: r.dur_s == null ? null : Number(r.dur_s), d: r.d, dow: r.dow, h: r.h, m: r.m }); i++; } else extra.delete(r); }
    const saves = rows.filter(r => r.action === 'create' || r.action === 'update').map(r => ({ actor_id: r.actor_id, action: r.action, at: new Date(r.occurred_at).getTime() }));
    return { timed: s, all: s.concat(saves).sort((a, b) => a.actor_id - b.actor_id || a.at - b.at) };
  };
  const N = prep(now), B = prep(before);
  const total = (l) => l.reduce((a, e) => a + e.seconds, 0);
  const who = (l) => new Set(l.map(e => e.actor_id));
  const used = who(N.timed), days = Math.max(1, ctx.days);
  const out = { people: used.size, enough: used.size >= MIN_PEOPLE, days };
  if (!out.enough) return out;

  const visits = visitsOf(N.all), vBefore = visitsOf(B.all);
  out.slow = slowSpots(visits, vBefore).slice(0, 6);
  out.jobs = jobTimes(visits).slice(0, 8).map(j => ({ name: j.screen.name, times: j.times, people: j.people, usual_minutes: r1(j.usual_s / 60), long_minutes: r1(j.long_s / 60), hours: j.hours }));

  const areaOf = (l) => { const m = {}; for (const e of l) if (e.seconds) { const a = screenOf(e.page).area; m[a] = (m[a] || 0) + e.seconds; } return m; };
  const aN = areaOf(N.timed), aB = areaOf(B.timed), tN = total(N.timed), tB = total(B.timed), pB = who(B.timed).size;
  out.hours = r1(tN / 3600); out.minutes_each_day = r1(tN / 60 / used.size / days);
  out.before = pB >= MIN_PEOPLE ? { people: pB, hours: r1(tB / 3600), minutes_each_day: r1(tB / 60 / pB / days) } : null;
  const areaPeople = new Map(); N.timed.forEach(e => { const a = screenOf(e.page).area; (areaPeople.get(a) || areaPeople.set(a, new Set()).get(a)).add(e.actor_id); });
  const big = AREAS.filter(a => aN[a] && areaPeople.get(a).size >= MIN_PEOPLE), rest = AREAS.filter(a => aN[a] && !big.includes(a));
  out.by_area = big.map(a => ({ area: a, hours: r1(aN[a] / 3600), share: Math.round(aN[a] / tN * 100), before: out.before && aB[a] ? r1(aB[a] / 3600) : null })).sort((x, y) => y.hours - x.hours);
  if (rest.length) out.by_area.push({ area: 'Parts only a few people use', hours: r1(rest.reduce((s, a) => s + aN[a], 0) / 3600), share: Math.round(rest.reduce((s, a) => s + aN[a], 0) / tN * 100), before: null });

  // the week: weekday by hour, average minutes for the whole team on one such day
  const cells = new Map(), weeks = days / 5;
  for (const e of N.timed) if (e.seconds) { const k = e.dow + '|' + e.h, c = cells.get(k) || cells.set(k, { s: 0, who: new Set() }).get(k); c.s += e.seconds; c.who.add(e.actor_id); }
  // a square with one or two people in it is shown as "a few people" during the day, and not at all outside opening hours:
  // somebody at a screen at two in the morning should not be found by looking for the only square lit up
  const inside = (dow, h) => dow >= 1 && dow <= 5 && h >= Number(ctx.open.slice(0, 2)) && h <= Number(ctx.close.slice(0, 2));
  out.week = [...cells].filter(([k, c]) => c.who.size >= CELL_PEOPLE || inside(...k.split('|').map(Number))).map(([k, c]) => { const [dow, h] = k.split('|').map(Number); return c.who.size >= CELL_PEOPLE ? { dow, h, minutes: Math.round(c.s / 60 / Math.max(1, weeks)) } : { dow, h, few: true }; }).sort((a, b) => a.dow - b.dow || a.h - b.h);

  // outside opening hours: a sign of too much to do, so it is said for the team or not at all
  const late = N.timed.filter(e => e.seconds && (e.dow === 0 || e.dow === 6 || ctx.closed.has(e.d) || hm(e) < ctx.open || hm(e) >= ctx.close));
  const lateWho = who(late).size;
  out.outside = lateWho >= MIN_PEOPLE ? { people: lateWho, hours: r1(total(late) / 3600), share: Math.round(total(late) / tN * 100), open: ctx.open, close: ctx.close }
    : { few: true, open: ctx.open, close: ctx.close };

  const cut = (field, order) => {
    const g = new Map(); people.filter(p => used.has(p.id)).forEach(p => { const k = p[field] || 'none'; (g.get(k) || g.set(k, { key: k, name: order(k), ids: new Set() }).get(k)).ids.add(p.id); });
    return foldSmall([...g.values()]).map(x => {
      const mine = N.timed.filter(e => x.ids.has(e.actor_id)), t = total(mine), a = areaOf(mine);
      const seen = {}; mine.forEach(e => { const k = screenOf(e.page).area; (seen[k] = seen[k] || new Set()).add(e.actor_id); });
      return { name: x.name, people: x.ids.size, minutes_each_day: r1(t / 60 / x.ids.size / days),
        most: Object.entries(a).filter(([k]) => seen[k].size >= CELL_PEOPLE).sort((p, q) => q[1] - p[1]).slice(0, 3).map(([area, s]) => ({ area, share: Math.round(s / t * 100) })) };
    });
  };
  out.by_room = cut('room', k => (k === 'none' ? 'No room set' : k));
  out.by_role = cut('role', k => ({ rooms: 'Room staff', leads: 'Room leaders', office: 'Office and leadership', learn: 'Apprentices and students' }[k] || 'Others'));
  return out;
}
const hm = (e) => `${String(e.h).padStart(2, '0')}:${String(e.m || 0).padStart(2, '0')}`;
const roleGroup = (role) => (/room_leader|lead_practitioner/.test(role) ? 'leads' : /apprentice|student|volunteer/.test(role) ? 'learn' : /manager|admin|head|owner|office|finance/.test(role) ? 'office' : /practitioner|teacher|assistant|key/.test(role) ? 'rooms' : 'other');

// ── the database side ─────────────────────────────────────────────────────────────────────────────────────────────
async function events(db, from, to) {
  const { rows } = await db.query(
    `SELECT a.actor_id, a.action, a.occurred_at, COALESCE(a.meta->>'page', '') AS page, COALESCE(a.meta->>'label', '') AS label, a.meta->>'dur_s' AS dur_s,
            x.t::date::text AS d, EXTRACT(DOW FROM x.t)::int AS dow, EXTRACT(HOUR FROM x.t)::int AS h, EXTRACT(MINUTE FROM x.t)::int AS m
       FROM audit_log a JOIN staff s ON s.id = a.actor_id AND NOT COALESCE(s.is_demo, false)
       CROSS JOIN LATERAL (SELECT a.occurred_at AT TIME ZONE 'Europe/London' AS t) x
      WHERE a.occurred_at >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND a.occurred_at < (($2::date + 1)::timestamp AT TIME ZONE 'Europe/London')
        AND a.entity_type = 'ui' AND a.action IN ('page_view', 'click', 'session_end', 'heartbeat')
      ORDER BY a.actor_id, a.occurred_at, a.id`, [from, to]);
  // one saved record a minute is enough to know that something was saved
  const saves = await db.query(
    `SELECT DISTINCT ON (a.actor_id, date_trunc('minute', a.occurred_at)) a.actor_id, 'update' AS action, a.occurred_at
       FROM audit_log a WHERE a.occurred_at >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND a.occurred_at < (($2::date + 1)::timestamp AT TIME ZONE 'Europe/London')
        AND a.action IN ('create', 'update') AND a.actor_id = ANY($3::int[]) AND COALESCE(a.actor_type, '') NOT IN ('parent', 'anonymous')
      ORDER BY 1, date_trunc('minute', a.occurred_at), a.occurred_at`, [from, to, [...new Set(rows.map(r => r.actor_id))]]);
  return rows.concat(saves.rows);
}

/** What got finished, for the whole team or one person: counts only. Each line says what it counts. */
async function finished(db, from, to, staffId = null) {
  const span = (c) => `${c} >= ($1::date::timestamp AT TIME ZONE 'Europe/London') AND ${c} < (($2::date + 1)::timestamp AT TIME ZONE 'Europe/London')`;
  const own = (c) => (staffId ? ` AND ${c} = $3` : ''), args = staffId ? [from, to, staffId] : [from, to];
  const one = async (sql) => { try { return (await db.query(sql, args)).rows[0]; } catch (e) { return null; } };
  const [o, n, d, r, u] = [
    await one(`SELECT count(*)::int AS n FROM observations WHERE deleted_at IS NULL AND COALESCE(review_status, 'published') = 'published' AND ${span('created_at')}${own('staff_id')}`),
    await one(`SELECT count(*)::int AS n FROM next_steps WHERE status = 'completed' AND ${span('closed_at')}${own('closed_by')}`),
    await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE created_at - occurred_at <= interval '2 hours')::int AS soon FROM diary_entries WHERE deleted_at IS NULL AND eylog_ref IS NULL AND ${span('occurred_at')}${own('staff_id')}`),
    await one(`SELECT count(*)::int AS n FROM reports WHERE sent_at IS NOT NULL AND ${span('sent_at')}${own('staff_id')}`),
    await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE updated_at < ($2::date - 14))::int AS old FROM observation_drafts WHERE updated_at < ($2::date + 1) AND $1::date IS NOT NULL${own('staff_id')}`),
  ];
  return { observations: o && o.n, next_steps: n && n.n, diary: d && d.n, diary_soon: d && d.n ? Math.round(d.soon / d.n * 100) : null, reports: r && r.n, drafts: u && u.n, drafts_old: u && u.old };
}

/** Weekly hours for up to twelve weeks, from the nightly totals (so it reaches back further than the detail). */
async function trend(db, today) {
  const { rows } = await db.query(
    `SELECT date_trunc('week', day)::date::text AS week, area, sum(active_seconds)::int AS s, count(DISTINCT staff_id)::int AS people
       FROM staff_activity_daily WHERE day >= date_trunc('week', $1::date) - interval '12 weeks' AND day < date_trunc('week', $1::date) GROUP BY GROUPING SETS ((1, 2), (1)) ORDER BY 1`, [today]);
  const by = new Map();
  for (const r of rows) { const w = by.get(r.week) || by.set(r.week, { week: r.week, hours: 0, people: 0, by_area: {} }).get(r.week); if (r.area == null) { w.hours = r1(r.s / 3600); w.people = r.people; } else if (r.people >= CELL_PEOPLE) w.by_area[r.area] = r1(r.s / 3600); }
  return [...by.values()].map(w => (w.people >= MIN_PEOPLE ? w : { week: w.week, few: true }));
}

const cache = new Map();
/** The whole page. opts: { today, weeks (1 to 12, default 4), fresh } */
async function teamWorkload(db, opts = {}) {
  const S = require('./signoff');
  const today = opts.today || S.londonYmd(new Date()), weeks = Math.min(12, Math.max(1, Number(opts.weeks) || 4));
  const key = `${process.env.PG_DB}|${process.env.PG_SCHEMA}|${today}|${weeks}`, had = cache.get(key);
  if (had && !opts.fresh && Date.now() - had.at < 15 * 60000) return had.r;
  const to = S.addDays(today, -1), from = S.addDays(today, -7 * weeks), bTo = S.addDays(from, -1), bFrom = S.addDays(from, -7 * weeks);
  const closed = new Set();
  try { for (const d of (await require('./closures').loadClosures(db, bFrom, to)).keys()) closed.add(d); } catch (_) { /* a count of weekdays then */ }
  const openDays = (a, b) => { let n = 0; for (let d = a; d <= b; d = S.addDays(d, 1)) if (!S.isWeekend(d) && !closed.has(d)) n++; return n; };
  const { rows: people } = await db.query(`SELECT s.id, r.name AS room, lower(COALESCE(s.role, '')) AS role FROM staff s LEFT JOIN rooms r ON r.id = s.room_id WHERE NOT COALESCE(s.is_demo, false)`);
  people.forEach(p => { p.role = roleGroup(p.role); });
  const set = async (k, d) => { const v = String((await S.getSetting(db, k)) || '').replace(/"/g, ''); return /^\d\d:\d\d$/.test(v) ? v : d; };
  const r = analyse(await events(db, from, to), await events(db, bFrom, bTo), people, { days: openDays(from, to), closed, open: await set('staff_usage_open', '07:30'), close: await set('staff_usage_close', '18:15') });
  Object.assign(r, { from, to, weeks, limits: LIMITS, min_people: MIN_PEOPLE });
  if (r.enough) {
    r.trend = await trend(db, today);
    const [a, b] = [await finished(db, from, to), await finished(db, bFrom, bTo)];
    r.finished = a; r.finished_before = b;
    const obsH = (r.by_area.find(x => x.area === 'Observations') || {}).hours;
    r.minutes_per_observation = a.observations >= 10 && obsH ? Math.round(obsH * 60 / a.observations) : null;
  }
  cache.set(key, { at: Date.now(), r }); if (cache.size > 20) cache.delete(cache.keys().next().value);
  return r;
}

module.exports = { teamWorkload, analyse, visitsOf, slowSpots, jobTimes, foldSmall, screenOf, finished, trend, roleGroup, LIMITS, MIN_PEOPLE, CELL_PEOPLE, SPOT_TIMES, events };
