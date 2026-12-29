const express = require('express');
const router  = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { capabilityLevel, levelRank } = require('../lib/capabilities');
const M = require('../lib/diary-merge'); // task 1581: never write an old or empty copy over a newer one
const OFF = require('../lib/off-wifi');   // 28 Dec 2026: an entry kept off Wi-Fi is recorded under the person who made it

router.use(authenticate);

// diary_entries CHECK constraints:
//   entry_type:    sleep | nappy | food | drink | note
//   sleep_quality: sound | restless | woke
//   nappy_state:   clean | wet | soiled | toilet
//   food_amount:   all | most | some | refused
//   food_meal:     breakfast | snack-am | lunch | snack-pm | tea
//   drink_type:    formula | EBM | cow | water | other

const SLEEP_Q_MAP = { asleep:'sound', sound:'sound', drowsy:'restless', restless:'restless', unsettled:'restless', awake:'woke', woke:'woke' };
const NAPPY_MAP   = { clean:'clean', dry:'clean', wet:'wet', soiled:'soiled', dirty:'soiled', toilet:'toilet' };
const FOOD_AMT_MAP= { all:'all', most:'most', some:'some', half:'some', small:'some', none:'refused', refused:'refused' };
const FOOD_MEAL_MAP={ breakfast:'breakfast', 'snack-am':'snack-am', 'morning snack':'snack-am', snack:'snack-am', lunch:'lunch', pudding:'pudding', 'snack-pm':'snack-pm', 'afternoon snack':'snack-pm', tea:'tea' }; // diaryfix2: + pudding (the CHECK allows it; it fell through to 'lunch')
const DRINK_MAP   = { formula:'formula', ebm:'EBM', 'breast milk':'EBM', expressed:'EBM', cow:'cow', 'cows milk':'cow', "cow's milk":'cow', water:'water', other:'other' };

function mapVal(map, v, fallback) {
  if (!v) return fallback || null;
  return map[v.toLowerCase()] || map[v] || fallback || null;
}

// Build the instant for a YYYY-MM-DD + HH:MM typed on a nursery tablet.
// 2026-09-29 — the times staff pick are London wall-clock times, but this parsed them in
// the container's zone (UTC), so every group sleep/nappy/bottle logged in BST was stored an
// hour late (09:55 picked → 10:55 shown). londonInstant reads them as London time.
const { londonInstant, londonParts } = require('../lib/employment-rules');
function ts(date, time, typed) {   // typed: when a tablet kept it off Wi-Fi, for the ones with no time of their own
  if (!date || !time) return (typed || new Date()).toISOString();
  const at = londonInstant(date, time);
  return (at || new Date()).toISOString();
}

// Minutes between two HH:MM strings
function diffMins(a, b) {
  if (!a || !b) return null;
  const toM = s => { const [h,m] = s.split(':').map(Number); return h*60+m; };
  let d = toM(b) - toM(a);
  if (d < 0) d += 1440;
  return d || null;
}

// POST /group — fan-out a group action across child_ids
// type:        sleep | nappy | food | bottle | toilet | observation
router.post('/group', OFF.carried('diary'), async (req, res) => {
  const { child_ids, type, date, common = {}, per_child = {}, notes } = req.body;
  if (!child_ids || !child_ids.length || !type) {
    return res.status(400).json({ error: 'child_ids and type required' });
  }

  const db   = getPool();
  const day  = date || londonParts(new Date()).ymd;
  // b605 review (17 Nov, task 1432): same end-of-day rule as /api/diary — after the day, only these roles.
  // Task 1581: something typed on its own day but held on a tablet with no connection may still be ADDED afterwards.
  const typedAt = M.enteredAt(req.body);
  const addOnly = day !== londonParts(req.madeAt || new Date()).ymd && !require('../middleware/auth').hasRole(req.user, ['manager', 'admin', 'deputy_manager', 'room_leader']);
  if (addOnly && !M.lateReplay(req.body, day)) {
    return res.status(403).json({ error: `That day (${day}) has ended — only a room leader, the deputy, a manager or admin can change its diary now.` });
  }
  // b160: EY flow saves as draft; end-of-day "Publish today's diary" makes it parent-visible.
  const status = req.body.status === 'draft' ? 'draft' : 'published';
  if (type === 'sleep' && common.start) {
    const badTime = require('../lib/diary-time-guard').sleepTimeProblem(ts(day, common.start), { route: 'POST /daily-diary/group', by: req.user && req.user.id, children: child_ids.length });
    if (badTime) return res.status(400).json(badTime);
    // Task 1581: a wake time that is not after the start was stored as a sleep of 23 hours (or dropped). Say so instead.
    const mins = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
    const wrong = child_ids.filter((id) => { const e = (per_child[id] || {}).end || common.end; return e && mins(e) <= mins(common.start); });
    if (wrong.length) return res.status(400).json({ code: 'woke_before_asleep', child_ids: wrong,
      error: `The wake time must be after ${common.start}. Check the times${wrong.length > 1 ? ' for ' + wrong.length + ' children' : ''} and save again.` });
  }
  const key = (await M.keysReady(db)) ? M.cleanKey(req.body.client_key) : null;
  const keptNewer = [];
  let created = 0;
  const ids = []; // b404: created/updated diary_entries.id per child, for autosave tracking on /ey/diary/entry

  // For food entries, resolve the day's dish from the menu recipe so the diary
  // timeline shows WHAT was eaten (EyLog model — food comes from the menu plan).
  let dishName = null;
  const recipeId = common.recipe_id ? parseInt(common.recipe_id, 10) : null;
  if (type === 'food' && recipeId) {
    try {
      const { rows } = await db.query(
        'SELECT name FROM menu_recipes WHERE id=$1', [recipeId]);
      dishName = rows[0] ? rows[0].name : null;
    } catch (e) { /* non-fatal: dish name is decorative */ }
  }

  const PCT = { all: 100, most: 75, half: 50, some: 25, none: 0, refused: 0 }; // b330 — must be one of food_intake_log's 0/25/50/75/100

  try {
    // login-20261023: a group "observation" is an observation — same rule as POST /api/observations
    // (observations.create at edit). Sleep/nappy/food/drink/note entries are unaffected.
    if (type === 'observation' && levelRank(await capabilityLevel(req.user, 'observations.create')) < levelRank('edit')) {
      return res.status(403).json({ error: 'capability_forbidden', capability: 'observations.create' });
    }
    if (type === 'observation') {
      const occurred_at = ts(day, common.time || londonParts(new Date()).hm);
      for (const child_id of child_ids) {
        await db.query(`
          INSERT INTO observations
            (child_id, staff_id, title, observation_text, eyfs_areas, next_steps,
             created_at, updated_at, shared_with_parents)
          VALUES ($1,$2,$3,$4,$5,$6,COALESCE($8::timestamptz, now()),now(),$7)
        `, [
          child_id, req.user.id,
          common.title || 'Group Observation',
          common.text  || '',
          common.eyfs_areas || [],
          notes || null,
          common.share !== false,
          occurred_at,   // bind the picked date/time (was dropped → stored now())
        ]);
        created++;
      }
    } else {
      for (const child_id of child_ids) {
        const pc = per_child[child_id] || per_child[String(child_id)] || {};
        let entry_type, occurred_at, duration_minutes, food_amount, food_meal,
            nappy_state, drink_ml, drink_type, sleep_quality;
        // item 3 (2026-07-29): nappy/toilet changes can record whether barrier
        // cream was applied (per-child pc.cream, or common.cream for the group).
        let cream_applied = null;

        switch (type) {
          case 'sleep':
            entry_type       = 'sleep';
            occurred_at      = ts(day, common.start || '', typedAt);
            duration_minutes = diffMins(common.start || '', pc.end || common.end || '');
            sleep_quality    = mapVal(SLEEP_Q_MAP, pc.status || common.status, 'sound');
            break;

          case 'nappy':
            entry_type    = 'nappy';
            occurred_at   = ts(day, common.time || '', typedAt);
            nappy_state   = mapVal(NAPPY_MAP, pc.state || common.state, 'wet');
            cream_applied = (pc.cream === true || pc.cream === 'true' ||
                             common.cream === true || common.cream === 'true') || null;
            break;

          case 'food':
            entry_type  = 'food';
            occurred_at = ts(day, common.time || '', typedAt);
            food_meal   = mapVal(FOOD_MEAL_MAP, common.meal, 'lunch');
            // EyLog model: every child defaults to "ate all"; per-child overrides win.
            food_amount = mapVal(FOOD_AMT_MAP, pc.amount != null ? String(pc.amount) : (common.amount != null ? String(common.amount) : null), 'all');
            break;

          case 'bottle':
            entry_type  = 'drink';
            occurred_at = ts(day, common.time || '', typedAt);
            drink_type  = String(common.drink_type || '').toLowerCase() === 'milk' ? null
                        : mapVal(DRINK_MAP, common.drink_type, 'formula');
            drink_ml    = pc.amount_ml != null ? parseInt(pc.amount_ml)
                        : common.amount_ml  != null ? parseInt(common.amount_ml) : null;
            break;

          case 'toilet':
            entry_type    = 'nappy';
            occurred_at   = ts(day, common.time || '', typedAt);
            nappy_state   = mapVal(NAPPY_MAP, pc.outcome || common.outcome, 'toilet');
            cream_applied = (pc.cream === true || pc.cream === 'true' ||
                             common.cream === true || common.cream === 'true') || null;
            break;

          case 'notes':
            // Free-text note per child (Notes tab). Text carried per_child below.
            entry_type  = 'note';
            occurred_at = ts(day, common.time || '', typedAt);
            break;

          case 'sun':
            // Sun-cream application. entry_type 'note' (no dedicated CHECK value);
            // recognisable "Sun cream applied…" text is built per_child below.
            entry_type  = 'note';
            occurred_at = ts(day, pc.suntime || common.time || '', typedAt);
            break;

          default:
            entry_type  = 'note';
            occurred_at = ts(day, common.time || common.start || '', typedAt);
        }

        // Note-style entries (Notes + Sun cream tabs) carry per-child content.
        // Skip children with nothing recorded so we never create empty notes.
        let noteText = null;
        if (type === 'notes') {
          // E3b (2026-10-20): the Notes tab on /ey/diary/entry has ONE textarea for the
          // whole group and sends it as top-level `notes`, with per_child empty — so this
          // read of pc.note found nothing, every child hit the `continue` below and the
          // room's note was silently dropped (201 created:0). A per-child note still wins;
          // the group note now applies to every selected child, which is what the one
          // textarea means. The client sends both from this build on.
          noteText = (pc.note != null ? String(pc.note).trim() : '')
                  || (notes != null ? String(notes).trim() : '')
                  || null;
          if (!noteText) continue;
        } else if (type === 'sun') {
          const applied = pc.applied === true || pc.applied === 'true';
          if (!applied) continue;
          noteText = pc.suntime ? `Sun cream applied at ${pc.suntime}` : 'Sun cream applied';
        }

        // For food, prefix the dish name (from the menu) onto the entry notes.
        // Note/sun types use their own per-child text computed above.
        let entryNotes = noteText != null ? noteText : (notes || null);
        if (type === 'food' && dishName) {
          entryNotes = notes ? `${dishName} — ${notes}` : dishName;
        }

        // diaryfix2 (2026-10-13): food is ONE entry per child per meal per day — the
        // rule POST /api/diary/group already keeps (b330). This quick-action path
        // always INSERTed, so saving the room's breakfast twice (or a tablet retry)
        // gave every child two breakfasts — prod on 2026-10-13 had 5 children with
        // three each. Update the existing row first; insert only when there is none.
        let foodUpd = null;
        if (type === 'food') {
          const there = await M.mealRow(db, child_id, food_meal, day);
          if (M.mealCheck(there, pc, food_amount, { at: typedAt, addOnly }) !== 'ok') { keptNewer.push({ child_id: Number(child_id), now: M.mealKey(there) }); ids.push(there.id); continue; }
          // b605 review: keep what this overwrites (task 1432).
          await db.query(`
            INSERT INTO diary_entry_history (entry_id, changed_by, previous_values)
            SELECT d.id, $6, to_jsonb(d) FROM diary_entries d
             WHERE d.child_id = $1 AND d.entry_type = 'food' AND d.food_meal = $4
               AND (d.occurred_at AT TIME ZONE 'Europe/London')::date = $5::date
               AND d.deleted_at IS NULL
               AND (d.food_amount IS DISTINCT FROM $2 OR ($3::text IS NOT NULL AND d.notes IS DISTINCT FROM $3::text))
          `, [child_id, food_amount || null, entryNotes, food_meal, day, req.user && req.user.id]).catch(() => {});
          foodUpd = await db.query(`
            UPDATE diary_entries SET food_amount = $2, notes = COALESCE($3, notes)
             WHERE child_id = $1 AND entry_type = 'food' AND food_meal = $4
               AND (occurred_at AT TIME ZONE 'Europe/London')::date = $5::date
               AND deleted_at IS NULL
            RETURNING id
          `, [child_id, food_amount || null, entryNotes, food_meal, day]);
        }
        if (foodUpd && foodUpd.rowCount) {
          ids.push(foodUpd.rows[0].id);
        } else {
        const ins = await M.insertEntry(db, { child_id, entry_type, occurred_at: occurred_at || new Date().toISOString(),
          duration_minutes: duration_minutes || null, food_amount: food_amount || null, food_meal: food_meal || null,
          nappy_state: nappy_state || null, drink_ml: drink_ml || null, drink_type: drink_type || null,
          sleep_quality: sleep_quality || null, notes: entryNotes, share_with_parents: common.share !== false,
          staff_id: req.user.id, status, cream_applied }, key && `${key}:${child_id}`);
        if (ins.id) ids.push(ins.id);
        }

        // Mirror food into food_intake_log (menu/allergen tracking) when we know the dish.
        // diaryfix2: DO UPDATE (was DO NOTHING) so a corrected amount reaches the mirror.
        if (type === 'food' && recipeId) {
          try {
            await db.query(`
              INSERT INTO food_intake_log
                (child_id, date, meal_type, recipe_id, amount_eaten_pct, notes, recorded_by)
              VALUES ($1,$2,$3,$4,$5,$6,$7)
              ON CONFLICT (child_id, date, meal_type) DO UPDATE SET
                recipe_id = EXCLUDED.recipe_id, amount_eaten_pct = EXCLUDED.amount_eaten_pct,
                notes = EXCLUDED.notes, recorded_by = EXCLUDED.recorded_by, recorded_at = now()
            `, [child_id, day, food_meal || common.meal || 'lunch', recipeId,
                PCT[food_amount] != null ? PCT[food_amount] : 100,
                notes || null, req.user.name || String(req.user.id)]);
          } catch (e) { /* non-fatal */ }
        }

        created++;
      }
    }

    res.status(201).json(keptNewer.length ? { created, ids, kept_newer: keptNewer } : { created, ids });
  } catch (e) {
    console.error('[daily-diary-group]', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
