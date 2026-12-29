'use strict';

const PR = require('./payment-references');
const CS = require('./card-settlement');
const EV = require('./has-column');   // rc3: on dev this is ./bank-match-evidence (b543), which is not on release

const FAMILY_KEY = (a) => `NULLIF(lower(btrim(${a}.primary_contact_email)), '')`;
const HISTORY_LABEL = 'Learned from past matched payments (b659)';
const MODEL_LABEL = 'Suggested by the local model, amount checked against the family\'s bills (b659)';

// One payer name, many families. A key made of these would point every family's
// voucher or council payment at whichever family happened to be matched first.
const SHARED_PAYER_RE = new RegExp('\\b(' + [
  'HMRC', 'HM REVENUE', 'NS ?& ?I', 'NSANDI', 'NATIONAL SAVINGS', 'TAX ?FREE', 'TFC', 'CHILDCARE SERVICE',
  'EALING', 'COUNCIL', 'BOROUGH', 'LBE', 'LONDON BORO', 'DWP', 'DEPARTMENT FOR', 'UNIVERSAL CREDIT',
  'EDENRED', 'COMPUTERSHARE', 'SODEXO', 'KIDDIVOUCHERS?', 'CARE ?4', 'FIDELITI', 'BUSY ?BEES? BENEFITS',
  'CO-?OP(ERATIVE)? FLEXIBLE', 'VOUCHERS?', 'ENJOY BENEFITS', 'GEMELLI', 'YOU ?AT ?WORK', 'APPRENTICE',
  'BCARD\\d*', 'BARCLAYCARD', 'OPAYO', 'ELAVON', 'SAGE ?PAY', 'WORLDPAY', 'STRIPE', 'GO ?CARDLESS', 'GC',
  'PAYROLL', 'SALARY', 'INTEREST',
].join('|') + ')\\b', 'i');

/**
 * Why this line's payer must not be learned, or null when it may be:
 *   'card_payout' | 'tfc' (HMRC's payer, or a TFC reference — which identifies the CHILD
 *   better than any payer could) | 'shared_name' (council, voucher scheme, provider…).
 */
function sharedPayerReason(line) {
  const text = [line.payee_name, line.description, line.reference, line.line_item_desc].filter(Boolean).join(' ');
  if (CS.isCardSettlementLine({ description: line.description, reference: line.reference, amount_pence: 1 })) return 'card_payout';
  if (PR.looksLikeTfcPayer(text) || PR.findTfcRefsInText(text).length) return 'tfc';
  return SHARED_PAYER_RE.test(text) ? 'shared_name' : null;
}
/** Is this line's payer one that pays for many families (or is not a payer at all)? */
const isSharedPayer = (line) => !!sharedPayerReason(line);

/**
 * Learn payer keys from every bank line already matched to a family.
 *
 * @param db      pool or client
 * @param opts    { dryRun = true, actorId = null }
 * @returns counts only — never a key, a name or a line.
 */
async function learnFromHistory(db, { dryRun = true, actorId = null } = {}) {
  const hasSource = await EV.hasColumn(db, 'ladn', 'payment_payer_links', 'source');
  const hasHash = await EV.hasColumn(db, 'ladn', 'payment_payer_links', 'payer_hash');

  // One row per (line, family): a succeeded payment on the line, or an applied proposal.
  const { rows } = await db.query(`
    WITH matched AS (
      SELECT p.bank_statement_line_id AS line_id, ${FAMILY_KEY('c')} AS family_key
        FROM payments p JOIN children c ON c.id = p.child_id
       WHERE p.bank_statement_line_id IS NOT NULL AND p.status = 'succeeded'
      UNION
      SELECT pr.bank_line_id, lower(btrim(pr.family_key))
        FROM payment_match_proposals pr
       WHERE pr.status = 'applied' AND pr.family_key IS NOT NULL
    )
    SELECT DISTINCT l.id, l.payee_name, l.description, l.reference, l.line_item_desc,
           l.transaction_date, m.family_key
      FROM matched m JOIN bank_statement_lines l ON l.id = m.line_id
     WHERE l.amount_pence > 0 AND l.excluded_reason IS NULL AND m.family_key IS NOT NULL`);

  const out = {
    dry_run: !!dryRun, matched_lines: new Set(rows.map((r) => r.id)).size,
    skipped_shared_payer: 0, skipped_shared_by_reason: { card_payout: 0, tfc: 0, shared_name: 0 }, skipped_no_key: 0,
    keys_seen: 0, keys_ambiguous: 0, keys_conflict_other_family: 0,
    keys_already_linked: 0, keys_new: 0, links_added: 0, links_count_refreshed: 0,
    families_with_matched_lines: 0, families_with_link_before: 0, families_with_link_after: 0,
    families_gaining_first_link: 0,
  };

  const byKey = new Map();          // key → { fams:Set, lines:Set, last:Date }
  const matchedFams = new Set();
  const sharedLines = new Set(), noKeyLines = new Set();
  for (const r of rows) {
    matchedFams.add(r.family_key);
    const why = sharedPayerReason(r);
    if (why) { if (!sharedLines.has(r.id)) out.skipped_shared_by_reason[why]++; sharedLines.add(r.id); continue; }
    const key = PR.payerKey(r.payee_name, r.description);
    if (!key) { noKeyLines.add(r.id); continue; }
    if (!byKey.has(key)) byKey.set(key, { fams: new Set(), lines: new Set(), last: null });
    const k = byKey.get(key);
    k.fams.add(r.family_key); k.lines.add(r.id);
    const d = r.transaction_date ? new Date(r.transaction_date) : null;
    if (d && (!k.last || d > k.last)) k.last = d;
  }
  out.skipped_shared_payer = sharedLines.size;
  out.skipped_no_key = noKeyLines.size;
  out.keys_seen = byKey.size;
  out.families_with_matched_lines = matchedFams.size;

  const { rows: links } = await db.query(
    `SELECT id, payer_key, family_key, times_used, last_used_at FROM payment_payer_links WHERE revoked_at IS NULL`);
  const live = new Map(links.map((l) => [l.payer_key, l]));
  const famsBefore = new Set(links.map((l) => l.family_key));
  out.families_with_link_before = famsBefore.size;
  const famsAfter = new Set(famsBefore);

  for (const [key, k] of byKey) {
    if (k.fams.size !== 1) { out.keys_ambiguous++; continue; }
    const family = [...k.fams][0];
    const have = live.get(key);
    if (have && have.family_key !== family) { out.keys_conflict_other_family++; continue; }
    const n = k.lines.size;
    if (have) {
      out.keys_already_linked++;
      const stale = (Number(have.times_used) || 0) < n || (!have.last_used_at && k.last);
      if (stale) {
        out.links_count_refreshed++;
        if (!dryRun) {
          await db.query(
            `UPDATE payment_payer_links
                SET times_used = GREATEST(times_used, $2),
                    last_used_at = GREATEST(COALESCE(last_used_at, $3::timestamptz), $3::timestamptz)
              WHERE id = $1 AND revoked_at IS NULL`, [have.id, n, k.last]);
        }
      }
      continue;
    }
    out.keys_new++;
    famsAfter.add(family);
    if (dryRun) { out.links_added++; continue; }
    const cols = ['payer_key', 'payer_label', 'family_key', 'confirmed_by', 'times_used', 'last_used_at'];
    const vals = [key, HISTORY_LABEL, family, actorId, n, k.last];
    if (hasHash) { cols.push('payer_hash'); vals.push(PR.hashPayerKey(key)); }
    if (hasSource) { cols.push('source'); vals.push('history'); }
    const r = await db.query(
      `INSERT INTO payment_payer_links (${cols.join(', ')})
       VALUES (${vals.map((_, i) => '$' + (i + 1)).join(', ')})
       ON CONFLICT (payer_key) WHERE revoked_at IS NULL DO NOTHING RETURNING id`, vals);
    out.links_added += r.rowCount;
  }
  out.families_with_link_after = famsAfter.size;
  out.families_gaining_first_link = [...famsAfter].filter((f) => !famsBefore.has(f)).length;
  return out;
}

/**
 * Every family that is on roll, or still has a bill open, has an LA-XXXX reference.
 * Uses the existing generator (payment-matcher ensureFamilyRef). Counts only.
 */
async function ensureFamilyRefs(db, { dryRun = true, actorId = null } = {}) {
  const { rows } = await db.query(`
    SELECT DISTINCT ${FAMILY_KEY('c')} AS family_key
      FROM children c
     WHERE ${FAMILY_KEY('c')} IS NOT NULL AND COALESCE(c.is_demo, false) = false
       AND (c.status = 'active'
            OR EXISTS (SELECT 1 FROM invoices i
                        WHERE i.child_id = c.id AND i.status IN ('sent','overdue') AND i.amount_pence > 0
                          AND COALESCE(i.source, '') <> 'eylog-import-b205' AND i.eylog_ref IS NULL))
       AND NOT EXISTS (SELECT 1 FROM family_payment_refs f
                        WHERE f.family_key = ${FAMILY_KEY('c')} AND f.retired_at IS NULL)`);
  const out = { dry_run: !!dryRun, families_missing_ref: rows.length, refs_created: 0 };
  if (dryRun) return out;
  const M = require('../services/payment-matcher');
  for (const r of rows) {
    const made = await M.ensureFamilyRef(db, r.family_key, actorId);
    if (made.created) out.refs_created++;
  }
  return out;
}

/**
 * The messy ones. For each line still in the queue that the matcher cannot place:
 *   1. CODE finds the families whose bills this amount equals (an open bill's
 *      outstanding, or a bill raised in the 70 days before the money arrived);
 *   2. the LOCAL model is shown the line and those families' names and picks one, or none;
 *   3. CODE checks the pick is one of the amount-checked families, and that the payer is
 *      not shared, ambiguous or already remembered — then stores a 'model' link.
 * A 'model' link makes the matcher SUGGEST that family. It never auto-applies.
 *
 * `ask(prompt)` → { family: <number>|null } — injected so tests need no model; the
 * default goes to the Ascent through sovereign-model (which refuses any non-local host).
 */
async function suggestMessy(db, { dryRun = true, ask = null, limit = 200 } = {}) {
  const M = require('../services/payment-matcher');
  const hasSource = await EV.hasColumn(db, 'ladn', 'payment_payer_links', 'source');
  const hasHash = await EV.hasColumn(db, 'ladn', 'payment_payer_links', 'payer_hash');
  const out = { dry_run: !!dryRun, queue_lines: 0, already_identified: 0, shared_payer: 0, no_key: 0,
                no_family_fits_amount: 0, asked_model: 0, model_said_none: 0, model_pick_rejected: 0,
                model_errors: 0, links_suggested: 0, line_ids_suggested: [] };
  if (!hasSource) { out.error = 'payment_payer_links.source is missing — run the b659 migration first'; return out; }

  const ctx = await M.loadMatchContext(db);
  const { rows: lines } = await db.query(`
    SELECT l.id, l.transaction_date, l.description, l.reference, l.payee_name, l.line_item_desc, l.amount_pence
      FROM bank_statement_lines l
     WHERE l.reconciled = false AND l.amount_pence > 0 AND l.excluded_reason IS NULL
       AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.bank_statement_line_id = l.id AND p.status = 'succeeded')
     ORDER BY l.transaction_date DESC, l.id DESC LIMIT $1`, [Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000)]);
  out.queue_lines = lines.length;
  if (!lines.length) return out;

  // Every bill a family has had, for the amount check, and the names the model reads.
  const { rows: bills } = await db.query(`
    SELECT ${FAMILY_KEY('c')} AS family_key, i.amount_pence, i.issued_on, i.status
      FROM invoices i JOIN children c ON c.id = i.child_id
     WHERE i.amount_pence > 0 AND i.status IN ('sent','overdue','paid') AND i.credit_note_for_id IS NULL
       AND COALESCE(i.source, '') <> 'eylog-import-b205' AND i.eylog_ref IS NULL
       AND ${FAMILY_KEY('c')} IS NOT NULL AND COALESCE(c.is_demo, false) = false`);
  const { rows: people } = await db.query(`
    SELECT ${FAMILY_KEY('c')} AS family_key, c.first_name, c.last_name, c.preferred_name,
           c.parent_1_name, c.parent_2_name
      FROM children c WHERE ${FAMILY_KEY('c')} IS NOT NULL AND COALESCE(c.is_demo, false) = false`);
  const namesOf = new Map();
  for (const p of people) {
    if (!namesOf.has(p.family_key)) namesOf.set(p.family_key, { children: new Set(), adults: new Set() });
    const f = namesOf.get(p.family_key);
    f.children.add([p.first_name, p.last_name].filter(Boolean).join(' '));
    if (p.preferred_name) f.children.add([p.preferred_name, p.last_name].filter(Boolean).join(' '));
    for (const a of [p.parent_1_name, p.parent_2_name]) if (a && a.trim()) f.adults.add(a.trim());
  }
  const { rows: links } = await db.query(`SELECT payer_key FROM payment_payer_links WHERE revoked_at IS NULL`);
  const linked = new Set(links.map((l) => l.payer_key));

  const askModel = ask || (async (prompt) => {
    const SM = require('./sovereign-model');
    const r = await SM.generateJSON({ prompt, numPredict: 60, temperature: 0 });
    if (!r.ok) throw new Error(r.error);
    return r.value;
  });

  const DAY = 86400000;
  for (const line of lines) {
    const hit = M.resolveLine(line, ctx);
    if (hit && (hit.kind || hit.ambiguous)) { out.already_identified++; continue; }
    if (isSharedPayer(line)) { out.shared_payer++; continue; }
    const key = PR.payerKey(line.payee_name, line.description);
    if (!key || linked.has(key)) { out.no_key++; continue; }

    const amount = Math.round(Number(line.amount_pence) || 0);
    const when = new Date(line.transaction_date);
    const fits = new Set();
    for (const f of (ctx.evidence ? ctx.evidence.families.values() : [])) {
      if ((f.open_invoices || []).some((i) => Math.round(Number(i.outstanding_pence)) === amount)) fits.add(f.family_key);
    }
    for (const b of bills) {
      if (Math.round(Number(b.amount_pence)) !== amount || !b.issued_on) continue;
      const gap = (when - new Date(b.issued_on)) / DAY;
      if (gap >= -7 && gap <= 70) fits.add(b.family_key);
    }
    const candidates = [...fits].filter((k) => namesOf.has(k)).slice(0, 12);
    if (!candidates.length) { out.no_family_fits_amount++; continue; }

    const list = candidates.map((k, i) => {
      const n = namesOf.get(k);
      return `${i + 1}. children: ${[...n.children].join(', ') || '—'}; adults: ${[...n.adults].join(', ') || '—'}`;
    }).join('\n');
    const prompt =
`A UK nursery received a bank transfer. Decide which ONE of the listed families sent it, from the text the bank recorded.
The payer may be a parent, a grandparent with a different surname, or may have typed a child's name with a spelling mistake.
Only answer with a family if the bank text names somebody in that family (allowing one or two typos). If nothing in the text points at a listed family, answer null. Do not guess from the amount: every listed family already has a bill for this amount.

Bank text: ${JSON.stringify([line.payee_name, line.description, line.reference, line.line_item_desc].filter(Boolean).join(' | '))}

Families:
${list}

Reply with JSON only: {"family": <number from the list, or null>}`;

    out.asked_model++;
    let pick = null;
    try {
      const v = await askModel(prompt);
      pick = v && Number.isInteger(Number(v.family)) && v.family !== null ? Number(v.family) : null;
    } catch (_) { out.model_errors++; continue; }
    if (pick === null) { out.model_said_none++; continue; }
    const family = candidates[pick - 1];
    if (!family) { out.model_pick_rejected++; continue; }       // not one of the amount-checked families

    out.links_suggested++;
    out.line_ids_suggested.push(line.id);
    linked.add(key);
    if (dryRun) continue;
    const cols = ['payer_key', 'payer_label', 'family_key', 'source'];
    const vals = [key, MODEL_LABEL, family, 'model'];
    if (hasHash) { cols.push('payer_hash'); vals.push(PR.hashPayerKey(key)); }
    await db.query(
      `INSERT INTO payment_payer_links (${cols.join(', ')})
       VALUES (${vals.map((_, i) => '$' + (i + 1)).join(', ')})
       ON CONFLICT (payer_key) WHERE revoked_at IS NULL DO NOTHING`, vals);
  }
  return out;
}

/**
 * How each ACTIVE family's next payment would be recognised. Counts only.
 * Every family has the LA- reference; this says how many ALSO have something the
 * family does not have to remember to type.
 */
async function coverage(db) {
  const { rows: [r] } = await db.query(`
    WITH fam AS (
      SELECT ${FAMILY_KEY('c')} AS k,
             bool_or(NULLIF(btrim(c.tfc_payment_reference), '') IS NOT NULL) AS has_tfc
        FROM children c
       WHERE c.status = 'active' AND COALESCE(c.is_demo, false) = false AND ${FAMILY_KEY('c')} IS NOT NULL
       GROUP BY 1)
    SELECT count(*)::int AS active_families,
           count(*) FILTER (WHERE EXISTS (SELECT 1 FROM family_payment_refs f WHERE f.family_key = fam.k AND f.retired_at IS NULL))::int AS with_la_reference,
           count(*) FILTER (WHERE EXISTS (SELECT 1 FROM payment_payer_links p WHERE p.family_key = fam.k AND p.revoked_at IS NULL))::int AS with_a_remembered_payer,
           count(*) FILTER (WHERE has_tfc)::int AS with_a_saved_tfc_reference,
           count(*) FILTER (WHERE NOT has_tfc AND NOT EXISTS (SELECT 1 FROM payment_payer_links p WHERE p.family_key = fam.k AND p.revoked_at IS NULL))::int AS la_reference_only,
           count(*) FILTER (WHERE NOT has_tfc AND NOT EXISTS (SELECT 1 FROM payment_payer_links p WHERE p.family_key = fam.k AND p.revoked_at IS NULL)
                              AND NOT EXISTS (SELECT 1 FROM payments pm JOIN children c2 ON c2.id = pm.child_id
                                               WHERE ${FAMILY_KEY('c2')} = fam.k AND pm.status = 'succeeded' AND pm.bank_statement_line_id IS NOT NULL))::int AS la_reference_only_never_paid_by_bank
      FROM fam`);
  return r;
}

module.exports = { learnFromHistory, ensureFamilyRefs, suggestMessy, isSharedPayer, sharedPayerReason, coverage,
                   SHARED_PAYER_RE, HISTORY_LABEL, MODEL_LABEL };
