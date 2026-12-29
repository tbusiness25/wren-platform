'use strict';

const { NOT_TEAM } = require('./task-groups');       // ['parent','accountant'] — who counts as "staff" at all
const { resolveCycle } = require('./newsletter-cycle'); // the one "what term is it" rule (school_terms)

// Every query below uses bare table names, like the rest of src/routes/messages.js —
// the pool's connection-time search_path (src/db/connection.js schema()) resolves them,
// so this never needs its own schema parameter.

function ymdToday() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Whole calendar years between dob and today (matches occupancy-v2.js ageYearsAt /
// Postgres extract(year from age(...))) — one age rule, not a second one.
function ageYearsAt(dob, dateStr) {
  const [by, bm, bd] = String(dob).slice(0, 10).split('-').map(Number);
  const [y, m, d] = dateStr.split('-').map(Number);
  let years = y - by;
  if (m < bm || (m === bm && d < bd)) years--;
  return years;
}

const TWO_YEAR_FUNDING_TYPES = new Set(['2yr_disadvantaged', '2yr_working', 'two_year']);

/**
 * Load every active, non-demo child with the fields every audience predicate needs,
 * grouped into families (shared active parent_portal_access login).
 */
async function loadFamilies(db) {
  const today = ymdToday();

  const { rows: kids } = await db.query(`
    SELECT c.id, c.date_of_birth::text AS dob, c.room_id, c.start_date::text AS start_date,
           c.leave_date::text AS leave_date,
           COALESCE(c.preferred_name, c.first_name) || ' ' || c.last_name AS name
      FROM children c
     WHERE c.is_active = true AND COALESCE(c.is_demo, false) = false
  `);

  const { rows: logins } = await db.query(`
    SELECT child_id, lower(email) AS email FROM parent_portal_access
     WHERE is_active = true AND child_id IS NOT NULL
  `).catch(() => ({ rows: [] }));

  const { rows: [term] } = await db.query(`SELECT id FROM funding_terms WHERE is_current = true LIMIT 1`)
    .catch(() => ({ rows: [null] }));
  const { rows: funding } = term
    ? await db.query(`
        SELECT child_id, funding_type, universal_hours_week::float AS uhw, extended_hours_week::float AS ehw
          FROM child_funding WHERE term_id = $1`, [term.id])
    : { rows: [] };
  const fundingByChild = new Map(funding.map(f => [f.child_id, f]));

  const { rows: attendingToday } = await db.query(`
    SELECT child_id FROM attendance WHERE date = $1 AND COALESCE(absent, false) = false
  `, [today]).catch(() => ({ rows: [] }));
  const attendingSet = new Set(attendingToday.map(r => r.child_id));

  const { rows: billPayers } = await db.query(`
    SELECT DISTINCT child_id FROM invoices
     WHERE bill_payer_email IS NOT NULL AND btrim(bill_payer_email) <> ''
  `).catch(() => ({ rows: [] }));
  const billPayerChildIds = new Set(billPayers.map(r => r.child_id));
  const { rows: contactEmails } = await db.query(`
    SELECT id AS child_id FROM children
     WHERE is_active = true AND primary_contact_email IS NOT NULL AND btrim(primary_contact_email) <> ''
  `).catch(() => ({ rows: [] }));
  for (const r of contactEmails) billPayerChildIds.add(r.child_id);

  let termEnd = null;
  try {
    const cycle = await resolveCycle(db, { frequency: 'termly', date: new Date() });
    termEnd = cycle.current ? cycle.current.end_date : null;
  } catch (_) { /* no school_terms loaded — leaving_this_term falls back to no upper bound */ }

  const childRows = kids.map(k => {
    const f = fundingByChild.get(k.id);
    return {
      id: k.id, name: k.name, room_id: k.room_id,
      age: k.dob ? ageYearsAt(k.dob, today) : null,
      start_date: k.start_date, leave_date: k.leave_date,
      funding_type: f ? f.funding_type : 'none',
      universal_hours_week: f ? Number(f.uhw) || 0 : 0,
      extended_hours_week: f ? Number(f.ehw) || 0 : 0,
      attending_today: attendingSet.has(k.id),
      has_bill_payer: billPayerChildIds.has(k.id),
    };
  });
  const childById = new Map(childRows.map(c => [c.id, c]));

  // Union-find families over shared parent_portal_access logins.
  const parent = new Map(childRows.map(c => [c.id, c.id]));
  function find(x) { while (parent.get(x) !== x) { x = parent.get(x); } return x; }
  function union(a, b) {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb)); // lower id wins — deterministic rep
  }
  const byEmail = new Map();
  for (const l of logins) {
    if (!childById.has(l.child_id)) continue; // inactive/demo child's login — ignore
    if (!byEmail.has(l.email)) byEmail.set(l.email, []);
    byEmail.get(l.email).push(l.child_id);
  }
  for (const ids of byEmail.values()) {
    for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }
  const familyMap = new Map(); // repId -> [childIds]
  for (const c of childRows) {
    const rep = find(c.id);
    if (!familyMap.has(rep)) familyMap.set(rep, []);
    familyMap.get(rep).push(c.id);
  }
  const families = [...familyMap.entries()].map(([repChildId, childIds]) => ({
    repChildId, childIds, children: childIds.map(id => childById.get(id)),
  }));

  return { families, termEnd, today };
}

// Each predicate runs against ONE CHILD; a family matches if ANY of its children do
// ("baby room parents" = parents with a child in the baby room, even if a sibling isn't).
function monthBounds(today) {
  const [y, m] = today.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  const p = n => String(n).padStart(2, '0');
  return { first: `${y}-${p(m)}-01`, last: `${y}-${p(m)}-${p(last)}` };
}

function parentAudiences(rooms, today, termEnd) {
  const { first, last } = monthBounds(today);
  const list = [
    { key: 'all_parents', label: 'All Parents (every active family)', pred: () => true },
  ];
  for (const r of rooms) {
    list.push({ key: `room_parents:${r.id}`, label: `${r.label} parents`, roomId: r.id,
      pred: c => c.room_id === r.id });
  }
  list.push(
    { key: 'under_2',  label: 'Under-2s',       pred: c => c.age != null && c.age < 2 },
    { key: 'age_2',    label: '2-year-olds',    pred: c => c.age === 2 },
    { key: 'age_3',    label: '3-year-olds',    pred: c => c.age === 3 },
    { key: 'age_4',    label: '4-year-olds',    pred: c => c.age === 4 },
    { key: 'funded',   label: 'Funded parents (any current-term funding)',
      pred: c => c.funding_type && c.funding_type !== 'none' },
    { key: 'funded_2yr', label: '2-year funded', pred: c => TWO_YEAR_FUNDING_TYPES.has(c.funding_type) },
    { key: 'funded_15h', label: '15 hours', pred: c => c.universal_hours_week > 0 && c.extended_hours_week <= 0 },
    { key: 'funded_30h', label: '30 hours', pred: c => c.extended_hours_week > 0 },
    { key: 'bill_payers', label: 'Bill payers', pred: c => c.has_bill_payer },
    { key: 'starting_this_month', label: 'Starting this month',
      pred: c => c.start_date && c.start_date >= first && c.start_date <= last },
    { key: 'leaving_this_term', label: 'Leaving this term',
      pred: c => c.leave_date && c.leave_date >= today && (!termEnd || c.leave_date <= termEnd) },
    { key: 'attending_today', label: 'Attending today', pred: c => c.attending_today },
  );
  const started = c => !c.start_date || c.start_date <= today;
  for (const a of list) {
    if (a.key === 'starting_this_month') continue;
    const pred = a.pred;
    a.pred = c => started(c) && pred(c);
  }
  return list;
}

function staffAudiences(rooms) {
  const list = [
    { key: 'all_staff', label: 'All Staff (staff group chat)', pred: () => true },
  ];
  for (const r of rooms) {
    list.push({ key: `room_staff:${r.id}`, label: `${r.label} staff`, roomId: r.id,
      pred: s => s.room_id === r.id });
  }
  list.push(
    { key: 'room_leaders', label: 'Room leaders', pred: s => s.role === 'room_leader' },
    { key: 'management',   label: 'Management',   pred: s => ['manager', 'deputy_manager', 'admin'].includes(s.role) },
    { key: 'apprentices',  label: 'Apprentices',  pred: s => s.role === 'apprentice' },
  );
  return list;
}

async function loadRooms(db) {
  const { rows } = await db.query(`SELECT id, COALESCE(display_name, name) AS label FROM rooms ORDER BY id`);
  return rows;
}

async function loadStaffRows(db) {
  const { rows } = await db.query(`
    SELECT id, first_name || ' ' || last_name AS name, role, room_id
      FROM staff WHERE is_active = true AND role <> ALL($1::text[])
  `, [NOT_TEAM]);
  return rows;
}

/**
 * Resolve a parent audience key to the set of FAMILIES it reaches.
 * @returns {Promise<{key,label,families:[{repChildId,childIds,names}],count}|null>}
 */
async function resolveParentAudience(db, key) {
  const { families, termEnd, today } = await loadFamilies(db);
  const rooms = await loadRooms(db);
  const def = parentAudiences(rooms, today, termEnd).find(a => a.key === key);
  if (!def) return null;
  const matched = families.filter(f => f.children.some(def.pred));
  return {
    key: def.key, label: def.label, roomId: def.roomId || null,
    count: matched.length,
    families: matched.map(f => ({
      repChildId: f.repChildId, childIds: f.childIds,
      names: f.children.map(c => c.name),
    })),
  };
}

/**
 * Resolve a staff audience key to the set of staff ids it reaches.
 * @returns {Promise<{key,label,staffIds:number[],names:string[],count}|null>}
 */
async function resolveStaffAudience(db, key) {
  const staff = await loadStaffRows(db);
  const rooms = await loadRooms(db);
  const def = staffAudiences(rooms).find(a => a.key === key);
  if (!def) return null;
  const matched = staff.filter(def.pred);
  return {
    key: def.key, label: def.label, roomId: def.roomId || null,
    count: matched.length,
    staffIds: matched.map(s => s.id),
    names: matched.map(s => s.name),
  };
}

/**
 * The full dropdown listing with live counts, optionally restricted to a single
 * room (room leaders — messages.js enforces this is their OWN room).
 */
async function listAudienceOptions(db, { roomScopeId = null } = {}) {
  const { families, termEnd, today } = await loadFamilies(db);
  const rooms = await loadRooms(db);
  const staff = await loadStaffRows(db);

  let parents = parentAudiences(rooms, today, termEnd);
  let staffDefs = staffAudiences(rooms);
  if (roomScopeId != null) {
    parents = parents.filter(a => a.roomId === roomScopeId);
    staffDefs = staffDefs.filter(a => a.roomId === roomScopeId);
  }

  return {
    parents: parents.map(a => ({ key: a.key, label: a.label,
      count: families.filter(f => f.children.some(a.pred)).length })),
    staff: staffDefs.map(a => ({ key: a.key, label: a.label,
      count: staff.filter(a.pred).length })),
  };
}

module.exports = {
  resolveParentAudience, resolveStaffAudience, listAudienceOptions,
  TWO_YEAR_FUNDING_TYPES,
};
