'use strict';
const { NOT_TEAM } = require('./task-groups');

const AGE_BANDS = Object.freeze([
  { key: 'under_2', label: 'Under 2',  test: (m) => m < 24 },
  { key: 'age_2',   label: '2 years',  test: (m) => m >= 24 && m < 36 },
  { key: 'age_3',   label: '3 years',  test: (m) => m >= 36 && m < 48 },
  { key: 'age_4',   label: '4 and over', test: (m) => m >= 48 },
]);
const CONTACT_TYPES = Object.freeze([
  { key: 'all_parents', label: 'Every parent on the record' },
  { key: 'parental_responsibility', label: 'Parental responsibility' },
  { key: 'bill_payer', label: 'Bill payer' },
  { key: 'primary', label: 'Primary contact' },
  { key: 'emergency', label: 'Emergency contacts only' },
]);
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ints = (a) => [...new Set((Array.isArray(a) ? a : []).map(Number).filter(Number.isInteger))];
const strs = (a, max = 40) => [...new Set((Array.isArray(a) ? a : []).map((s) => String(s).trim()).filter(Boolean))].slice(0, max);
const soft = async (p, dflt) => { try { return await p; } catch (e) { if (e.code === '42P01' || e.code === '42703') return dflt; throw e; } };

/** Make whatever the browser sent into a spec with nothing unexpected in it. */
function clean(spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const st = s.staff || {}; const pa = s.parents || {}; const wl = s.waiting_list || {}; const en = s.enquiries || {};
  const types = strs(pa.contact_types).filter((k) => CONTACT_TYPES.some((c) => c.key === k));
  return {
    staff: { on: !!st.on, room_ids: ints(st.room_ids), roles: strs(st.roles) },
    parents: { on: !!pa.on, room_ids: ints(pa.room_ids), age_bands: strs(pa.age_bands).filter((k) => AGE_BANDS.some((b) => b.key === k)),
      tags: strs(pa.tags), funded: ['funded', 'not_funded'].includes(pa.funded) ? pa.funded : 'any', contact_types: types },
    waiting_list: { on: !!wl.on, rooms: strs(wl.rooms) },
    enquiries: { on: !!en.on },
  };
}

/** What the page needs to draw the pickers: rooms, roles in use, tags in use. No people. */
async function options(db) {
  const rooms = (await db.query('SELECT id, COALESCE(display_name, name) AS label FROM rooms ORDER BY id')).rows;
  const roles = (await db.query(`SELECT role, count(*)::int AS n FROM staff WHERE is_active = true AND COALESCE(is_demo,false) = false AND role <> ALL($1) GROUP BY role ORDER BY n DESC`, [NOT_TEAM])).rows;
  const tags = (await soft(db.query(`SELECT t.tag, count(DISTINCT t.child_id)::int AS n FROM child_tags t JOIN children c ON c.id = t.child_id AND c.is_active = true GROUP BY t.tag ORDER BY t.tag`), { rows: [] })).rows;
  const wlRooms = (await soft(db.query(`SELECT room_needed AS room, count(*)::int AS n FROM waiting_list WHERE archived_at IS NULL AND merged_into_id IS NULL AND status IN ('waiting','viewing') AND room_needed IS NOT NULL GROUP BY 1 ORDER BY 1`), { rows: [] })).rows;
  return { rooms, roles, tags, waiting_rooms: wlRooms, age_bands: AGE_BANDS.map(({ key, label }) => ({ key, label })), contact_types: CONTACT_TYPES };
}

async function resolveStaff(db, st) {
  const where = ['s.is_active = true', 'COALESCE(s.is_demo,false) = false', 's.role <> ALL($1)']; const args = [NOT_TEAM];
  if (st.room_ids.length) { args.push(st.room_ids); where.push(`s.room_id = ANY($${args.length})`); }
  if (st.roles.length) { args.push(st.roles); where.push(`s.role = ANY($${args.length})`); }
  const { rows } = await db.query(`SELECT s.id FROM staff s WHERE ${where.join(' AND ')} ORDER BY s.id`, args);
  return rows.map((r) => r.id);
}

async function resolveParents(db, pa, withEmails) {
  const kids = (await db.query(`
    SELECT c.id, c.room_id,
           (extract(year FROM age(current_date, c.date_of_birth)) * 12 + extract(month FROM age(current_date, c.date_of_birth)))::int AS months
      FROM children c
     WHERE c.is_active = true AND COALESCE(c.is_demo,false) = false
       AND (c.start_date IS NULL OR c.start_date <= current_date)
       AND (c.leave_date IS NULL OR c.leave_date >= current_date)`)).rows;
  let set = kids;
  if (pa.room_ids.length) set = set.filter((c) => pa.room_ids.includes(c.room_id));
  if (pa.age_bands.length) {
    const bands = AGE_BANDS.filter((b) => pa.age_bands.includes(b.key));
    set = set.filter((c) => c.months != null && bands.some((b) => b.test(c.months)));
  }
  if (pa.tags.length) {
    const tagged = new Set((await soft(db.query('SELECT DISTINCT child_id FROM child_tags WHERE tag = ANY($1)', [pa.tags]), { rows: [] })).rows.map((r) => r.child_id));
    set = set.filter((c) => tagged.has(c.id));
  }
  if (pa.funded !== 'any') {
    const funded = new Set((await soft(db.query(`
      SELECT f.child_id FROM child_funding f JOIN funding_terms t ON t.id = f.term_id AND t.is_current = true
       WHERE COALESCE(f.funding_type, 'none') <> 'none'`), { rows: [] })).rows.map((r) => r.child_id));
    set = set.filter((c) => (pa.funded === 'funded') === funded.has(c.id));
  }
  const childIds = set.map((c) => c.id).sort((a, b) => a - b);

  // families: children sharing an active parent login (the message-audiences.js rule), one thread each
  const logins = (await soft(db.query(`SELECT child_id, lower(email) AS email FROM parent_portal_access WHERE is_active = true AND child_id = ANY($1)`, [childIds]), { rows: [] })).rows;
  const rep = new Map(childIds.map((id) => [id, id]));
  const find = (x) => { while (rep.get(x) !== x) x = rep.get(x); return x; };
  const byEmail = new Map();
  for (const l of logins) { if (!byEmail.has(l.email)) byEmail.set(l.email, []); byEmail.get(l.email).push(l.child_id); }
  for (const ids of byEmail.values()) for (let i = 1; i < ids.length; i++) { const a = find(ids[0]); const b = find(ids[i]); if (a !== b) rep.set(Math.max(a, b), Math.min(a, b)); }
  const familyReps = [...new Set(childIds.map(find))].sort((a, b) => a - b);
  const withLogin = new Set(logins.map((l) => l.child_id));

  // email addresses, by the kind of contact asked for
  const types = pa.contact_types.length ? pa.contact_types : ['all_parents'];
  const emails = new Map();   // email -> Set(child ids)
  const add = (email, childId) => { const e = String(email || '').trim().toLowerCase(); if (!EMAIL_RE.test(e)) return; if (!emails.has(e)) emails.set(e, new Set()); emails.get(e).add(childId); };
  const contactIds = new Set(); const notes = [];
  if (childIds.length) {
    const recs = (await db.query('SELECT id, parent_1_email, parent_2_email, primary_contact_email FROM children WHERE id = ANY($1)', [childIds])).rows;
    const contacts = (await soft(db.query(`
      SELECT k.id, k.primary_email, k.parental_responsibility, k.is_emergency_contact, k.child_ids
        FROM contacts k WHERE k.archived_at IS NULL AND k.child_ids && $1::int[]`, [childIds]), { rows: [] })).rows;
    const mine = (childId, test) => contacts.filter((k) => (k.child_ids || []).includes(childId) && test(k));
    if (types.includes('all_parents')) {
      for (const r of recs) { add(r.parent_1_email, r.id); add(r.parent_2_email, r.id); add(r.primary_contact_email, r.id); }
      for (const l of logins) add(l.email, l.child_id);
    }
    if (types.includes('parental_responsibility')) {
      let fallback = 0;
      for (const r of recs) {
        const pr = mine(r.id, (k) => k.parental_responsibility === true);
        if (pr.length) pr.forEach((k) => { contactIds.add(k.id); add(k.primary_email, r.id); });
        else { fallback++; add(r.parent_1_email, r.id); add(r.parent_2_email, r.id); }   // nobody ticked yet: the two parents on the registration form
      }
      if (fallback) notes.push(`${fallback} of ${recs.length} children have nobody ticked as having parental responsibility, so parent 1 and parent 2 on the record are used for them.`);
    }
    if (types.includes('bill_payer')) {
      const inv = (await soft(db.query(`SELECT DISTINCT ON (child_id) child_id, bill_payer_email FROM invoices
        WHERE child_id = ANY($1) AND bill_payer_email IS NOT NULL AND btrim(bill_payer_email) <> '' ORDER BY child_id, id DESC`, [childIds]), { rows: [] })).rows;
      const byChild = new Map(inv.map((i) => [i.child_id, i.bill_payer_email]));
      for (const r of recs) add(byChild.get(r.id) || r.primary_contact_email || r.parent_1_email, r.id);
    }
    if (types.includes('primary')) for (const r of recs) add(r.primary_contact_email || r.parent_1_email, r.id);
    if (types.includes('emergency')) {
      let none = 0;
      for (const r of recs) {
        const em = mine(r.id, (k) => k.is_emergency_contact === true);
        if (!em.some((k) => EMAIL_RE.test(String(k.primary_email || '').trim()))) none++;
        em.forEach((k) => { contactIds.add(k.id); add(k.primary_email, r.id); });
      }
      if (none) notes.push(`${none} of ${recs.length} children have no emergency contact with an email address (most are phone only).`);
    }
  }
  const blocked = new Set((await soft(db.query('SELECT lower(parent_email) AS e FROM parent_message_blocks'), { rows: [] })).rows.map((r) => r.e));
  let blockedCount = 0;
  for (const e of [...emails.keys()]) if (blocked.has(e)) { emails.delete(e); blockedCount++; }
  const reached = new Set(); for (const s of emails.values()) s.forEach((id) => reached.add(id));
  const out = {
    children: childIds.length, child_ids: childIds, families: familyReps.length, family_child_ids: familyReps,
    children_with_app_login: childIds.filter((id) => withLogin.has(id)).length,
    emails: emails.size, children_with_no_email: childIds.filter((id) => !reached.has(id)), contact_ids: [...contactIds].sort((a, b) => a - b),
    blocked: blockedCount, contact_types: types, notes,
  };
  if (withEmails) out._emails = [...emails.keys()];
  return out;
}

async function resolveWaiting(db, wl, withEmails) {
  const args = []; let extra = '';
  if (wl.rooms.length) { args.push(wl.rooms); extra = ` AND room_needed = ANY($${args.length})`; }
  const rows = (await soft(db.query(`SELECT id, lower(btrim(parent_email)) AS e FROM waiting_list
     WHERE archived_at IS NULL AND merged_into_id IS NULL AND status IN ('waiting','viewing')${extra} ORDER BY id`, args), { rows: [] })).rows;
  const ok = rows.filter((r) => EMAIL_RE.test(r.e || ''));
  const out = { entries: rows.length, ids: rows.map((r) => r.id), emails: new Set(ok.map((r) => r.e)).size, no_email: rows.length - ok.length };
  if (withEmails) out._emails = [...new Set(ok.map((r) => r.e))];
  return out;
}

async function resolveEnquiries(db, withEmails) {
  const rows = (await soft(db.query(`SELECT id, lower(btrim(parent_email)) AS e FROM enquiries
     WHERE COALESCE(status,'new') <> 'lost' AND COALESCE(stage,'new') NOT IN ('lost','registered','on_waiting_list') ORDER BY id`), { rows: [] })).rows;
  const ok = rows.filter((r) => EMAIL_RE.test(r.e || ''));
  const out = { entries: rows.length, ids: rows.map((r) => r.id), emails: new Set(ok.map((r) => r.e)).size, no_email: rows.length - ok.length };
  if (withEmails) out._emails = [...new Set(ok.map((r) => r.e))];
  return out;
}

/**
 * @returns counts and ids; with { withEmails:true } each group also carries `_emails` (never store or return those).
 */
async function resolve(db, spec, { withEmails = false } = {}) {
  const s = clean(spec);
  const out = { spec: s, groups: {}, total_people: 0, audience: 'internal', summary: '' };
  const bits = [];
  if (s.staff.on) {
    const ids = await resolveStaff(db, s.staff);
    out.groups.staff = { count: ids.length, staff_ids: ids };
    bits.push(`${ids.length} staff`);
    out.total_people += ids.length;
  }
  if (s.parents.on) {
    const p = await resolveParents(db, s.parents, withEmails);
    out.groups.parents = p;
    bits.push(`${p.families} ${p.families === 1 ? 'family' : 'families'} (${p.children} ${p.children === 1 ? 'child' : 'children'}, ${p.emails} email ${p.emails === 1 ? 'address' : 'addresses'})`);
    out.total_people += Math.max(p.families, p.emails);
  }
  if (s.waiting_list.on) {
    const w = await resolveWaiting(db, s.waiting_list, withEmails);
    out.groups.waiting_list = w; bits.push(`${w.emails} on the waiting list`); out.total_people += w.emails;
  }
  if (s.enquiries.on) {
    const e = await resolveEnquiries(db, withEmails);
    out.groups.enquiries = e; bits.push(`${e.emails} open enquiries`); out.total_people += e.emails;
  }
  const outward = s.parents.on || s.waiting_list.on || s.enquiries.on;
  out.audience = outward ? 'families' : s.staff.on ? 'staff' : 'internal';
  out.mixed = outward && s.staff.on;
  out.summary = bits.join(' + ') || 'Nobody chosen yet';
  return out;
}

/** Take the addresses out of a resolved answer before it is stored or sent to a browser. */
function strip(resolved) {
  const r = JSON.parse(JSON.stringify(resolved));
  for (const g of Object.values(r.groups || {})) delete g._emails;
  return r;
}

module.exports = { resolve, strip, clean, options, AGE_BANDS, CONTACT_TYPES };
