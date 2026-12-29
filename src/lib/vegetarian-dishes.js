'use strict';
const { getMenuForDate, getActiveMenuGroup } = require('./menu-rotation');

const lunchOnly = (t) => String(t || '').replace(/\s*·\s*Pudding:.*$/i, '').replace(/^Pudding:.*$/i, '').trim();
/** "Shepherd's pie" and "Shepherds Pie · Pudding: Semolina" are the same lunch. */
const keyOf = (t) => lunchOnly(t).toLowerCase().replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/** Map of lunch key → { name, allergens }. A nursery without the table simply has none filled in. */
async function loadSwaps(db) {
  try {
    const { rows } = await db.query(`SELECT dish_key, vegetarian_name, allergens FROM menu_vegetarian_dishes WHERE vegetarian_name <> ''`);
    return new Map(rows.map((r) => [r.dish_key, { name: r.vegetarian_name, allergens: r.allergens || [] }]));
  } catch (e) {
    if (e.code !== '42P01') console.error('[vegetarian-dishes]', e.message);
    return new Map();
  }
}

// Ideas only, shown beside an empty box. Nobody has said the kitchen makes these.
const IDEAS = [
  [/shepherd/, 'Lentil shepherd’s pie'], [/lasagne/, 'Vegetable lasagne'], [/bolognese/, 'Lentil bolognese with spaghetti'],
  [/fish pie/, 'Vegetable and bean pie'], [/fish finger/, 'Vegetable fingers, mash and peas'], [/tuna macaroni/, 'Macaroni and sweetcorn cheese'],
  [/tuna/, 'Cheese and sweetcorn pasta'], [/salmon.*tomato/, 'Cheese and tomato pasta bake'], [/salmon.*broccoli/, 'Cheese and broccoli pasta bake'],
  [/salmon.*pea/, 'Cheese and pea pasta bake'], [/lamb casserole/, 'Butter bean casserole'],
];
const ideaFor = (dish) => { const k = keyOf(dish); const hit = IDEAS.find(([re]) => re.test(k)); return hit ? hit[1] : null; };

const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DAYS = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

/**
 * The form: the next four open weeks as they will be served, then any other lunch on the menu parents can page through.
 * `needs` = there is meat or fish in its name (the same rule as the diary and the kitchen board), or somebody who knows the
 * recipe has given it a vegetarian dish anyway.
 */
async function form(db, today) {
  const ks = require('./kitchen-simple');
  const { loadClosures, isClosedOn } = require('./closures');
  const veg = { dietary_requirements: 'vegetarian' };
  const { rows } = await db.query('SELECT dish_key, vegetarian_name, allergens, updated_at FROM menu_vegetarian_dishes');
  const saved = new Map(rows.map((r) => [r.dish_key, r]));
  const line = (dish, allergens) => {
    const alt = ks.dietAlternative(veg, dish, allergens || []);
    const s = saved.get(keyOf(dish));
    const name = (s && s.vegetarian_name) || '';
    return { dish, needs: !!alt || !!name, idea: alt ? ideaFor(dish) : null, name, allergens: (s && s.vegetarian_name && s.allergens) || [], updated_at: s ? s.updated_at : null };
  };

  const dow = new Date(today + 'T12:00:00Z').getUTCDay();
  let monday = addDays(today, dow === 0 ? 1 : dow === 6 ? 2 : 1 - dow);
  const closures = await loadClosures(db, monday, addDays(monday, 70));
  const weeks = [], seen = new Map();
  for (let tries = 0; weeks.length < 4 && tries < 10; tries++, monday = addDays(monday, 7)) {
    if ([0, 1, 2, 3, 4].map((i) => addDays(monday, i)).every((d) => d < today || isClosedOn(closures, d))) continue;   // over, or shut
    const [pre, baby] = await Promise.all([getMenuForDate(db, monday, 'preschool'), getMenuForDate(db, monday, 'baby')]);
    const days = [];
    for (let d = 1; d <= 5; d++) {
      const pick = (m) => { const r = (m.items || []).find((x) => x.day_of_week === d && x.meal_type === 'lunch'); return r ? { dish: r.dish !== undefined ? r.dish : lunchOnly(r.description), al: r.dish_allergens || r.allergens } : null; };
      const a = pick(pre), b = pick(baby);
      for (const [x, room] of [[a, null], [b, 'Baby Room']]) {
        if (!x || !x.dish || (room && a && keyOf(a.dish) === keyOf(x.dish))) continue;
        const l = line(x.dish, x.al);
        const first = seen.get(keyOf(x.dish));
        if (first) l.same_as = first; else seen.set(keyOf(x.dish), `${DAYS[d]}, week of ${monday}`);
        days.push(Object.assign({ day: DAYS[d], date: addDays(monday, d - 1), room }, l));
      }
    }
    weeks.push({ monday, days });
  }

  const extra = [];
  const group = await getActiveMenuGroup(db, weeks[0] ? weeks[0].monday : today);
  if (group) {
    const { rows: items } = await db.query(
      `SELECT week_number, day_of_week, description, allergens FROM menu_items
        WHERE menu_group_id = $1 AND meal_type = 'lunch' ORDER BY week_number, day_of_week`, [group.id]);
    for (const it of items) {
      const dish = lunchOnly(it.description);
      if (!dish || /^placeholder/i.test(dish) || seen.has(keyOf(dish))) continue;
      const l = line(dish, it.allergens);
      if (!l.needs) continue;
      seen.set(keyOf(dish), true);
      extra.push(Object.assign({ day: DAYS[it.day_of_week] || '', week: it.week_number }, l));
    }
  }
  const boxes = [...weeks.flatMap((w) => w.days), ...extra].filter((l) => l.needs && !l.same_as);
  return { weeks, extra, menu_name: group ? group.name : null, needed: boxes.length, filled: boxes.filter((l) => l.name).length, allergens: ks.ALLERGEN_NAMES };
}

/** Save one lunch's vegetarian dish. Returns { saved } or { status, error, sounds_like }. */
async function save(db, { dish, name, allergens, none, sure, user }) {
  const ks = require('./kitchen-simple');
  dish = lunchOnly(dish).slice(0, 300); name = String(name || '').replace(/\s+/g, ' ').trim();
  if (!keyOf(dish)) return { status: 400, error: 'Which lunch is this for?' };
  if (name.length > 120) return { status: 400, error: 'Please keep the name under 120 letters.' };
  const al = [...new Set((Array.isArray(allergens) ? allergens : []).map((a) => String(a).toLowerCase().trim()))];
  if (name) {
    if (al.some((a) => !ks.ALLERGEN_NAMES.includes(a))) return { status: 400, error: 'One of the allergens is not on the list.' };
    if (!al.length && none !== true) return { status: 400, error: 'Tick what the dish contains, or "None of these".' };
    if (al.length && none === true) return { status: 400, error: 'Tick what the dish contains, or "None of these", not both.' };
    const word = ks.soundsLikeMeat(name);
    if (word && sure !== true) return { status: 409, sounds_like: word, error: `"${name}" sounds like it has ${word} in it. Is it vegetarian?` };
    if (al.includes('fish') || al.includes('crustaceans') || al.includes('molluscs')) return { status: 400, error: 'A vegetarian dish cannot contain fish or shellfish.' };
  }
  await db.query(
    `INSERT INTO menu_vegetarian_dishes (dish_key, dish_name, vegetarian_name, allergens, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (dish_key) DO UPDATE SET dish_name = EXCLUDED.dish_name, vegetarian_name = EXCLUDED.vegetarian_name,
       allergens = EXCLUDED.allergens, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [keyOf(dish), dish, name, name ? al : [], (user && Number(user.id)) || null]);
  return { saved: true, dish, name, allergens: name ? al : [] };
}

module.exports = { keyOf, lunchOnly, loadSwaps, form, save };
