'use strict';

const PR = require('./payment-references');

// code → what the office sees. `category` is what is stored on the line.
const TYPES = {
  employer_contribution: { label: 'Employer contribution', hint: 'e.g. the regular £150' },
  la_funding:            { label: 'Funding payment (Ealing / LA)', hint: 'funded hours paid by the council' },
  tfc_unassigned:        { label: 'Tax-Free Childcare — not tied to a child', hint: 'TFC money with no child to put it on' },
  refund_in:             { label: 'Refund or transfer back', hint: 'a supplier refund, or money moved back in' },
  owner_money:           { label: 'Owner money in', hint: 'money the owner put into the business' },
  other_non_fee:         { label: 'Other', hint: 'say what it is', needsNote: true },
};
const CODES = Object.keys(TYPES);
const isNonFee = (category) => !!category && Object.prototype.hasOwnProperty.call(TYPES, category);
const labelOf = (category) => (isNonFee(category) ? TYPES[category].label : null);

/** The fingerprint a pre-set is keyed on: who sent it + how much. Hash only. */
function presetKey(line) {
  const hash = PR.payerHash(line && line.payee_name, line && line.description);
  const amount = Math.round(Number(line && line.amount_pence) || 0);
  return hash && amount > 0 ? `${hash}|${amount}` : null;
}

/**
 * Every (payer, amount) a PERSON has typed as non-fee income → the type they gave it.
 * A payer+amount typed two different ways is no pre-set at all (two answers is not
 * more certain than one). Returns Map(presetKey → code).
 */
async function loadPresets(db) {
  const { rows } = await db.query(`
    SELECT l.payee_name, l.description, l.amount_pence, l.category
      FROM bank_statement_lines l
     WHERE l.excluded_by IS NOT NULL AND l.amount_pence > 0
       AND l.category = ANY($1::text[])`, [CODES]);
  const seen = new Map();
  for (const r of rows) {
    const k = presetKey(r);
    if (!k) continue;
    if (!seen.has(k)) seen.set(k, new Set());
    seen.get(k).add(r.category);
  }
  const out = new Map();
  for (const [k, set] of seen) if (set.size === 1) out.set(k, [...set][0]);
  return out;
}

/** For lines still in the queue: line id → { code, label } where a pre-set fits. */
async function presetsFor(db, lines) {
  const out = new Map();
  if (!lines || !lines.length) return out;
  const presets = await loadPresets(db);
  if (!presets.size) return out;
  for (const l of lines) {
    const code = presets.get(presetKey(l));
    if (code) out.set(l.line_id || l.id, { code, label: TYPES[code].label });
  }
  return out;
}

/**
 * Set a line aside as non-fee income. The caller has already checked the line is in
 * the queue. bank_category takes the bank's own value ONCE (COALESCE) so typing a
 * line twice cannot lose it.
 */
async function markLine(db, lineId, code, reasonText, actorId) {
  if (!isNonFee(code)) throw new Error('not a non-fee type');
  const r = await db.query(`
    UPDATE bank_statement_lines
       SET bank_category = CASE WHEN category = ANY($5::text[]) THEN bank_category
                                ELSE COALESCE(bank_category, category) END,
           category = $2, excluded_reason = $3, excluded_by = $4, excluded_at = NOW()
     WHERE id = $1 AND reconciled = false AND excluded_reason IS NULL`,
    [lineId, code, reasonText, actorId, CODES]);
  return r.rowCount;
}

/** SQL fragment for Put back: the bank's own category returns, the type goes. */
const RESTORE_CATEGORY_SQL =
  `category = CASE WHEN category = ANY('{${CODES.join(',')}}'::text[]) THEN bank_category ELSE category END`;

/**
 * Non-fee income by type per month: counts and pence only.
 * @returns {Promise<{months:string[], types:{code,label}[], rows:{month,code,count,pence}[], total_pence:number}>}
 */
async function monthlySummary(db, { months = 6 } = {}) {
  const n = Math.min(Math.max(parseInt(months, 10) || 6, 1), 24);
  const { rows } = await db.query(`
    SELECT to_char(date_trunc('month', l.transaction_date), 'YYYY-MM') AS month,
           l.category AS code, COUNT(*)::int AS count, COALESCE(SUM(l.amount_pence), 0)::bigint AS pence
      FROM bank_statement_lines l
     WHERE l.amount_pence > 0 AND l.excluded_reason IS NOT NULL
       AND l.category = ANY($1::text[])
       AND l.duplicate_of_line_id IS NULL
       AND l.transaction_date >= date_trunc('month', CURRENT_DATE) - make_interval(months => $2::int - 1)
     GROUP BY 1, 2 ORDER BY 1 DESC, 2`, [CODES, n]);
  const out = rows.map((r) => ({ month: r.month, code: r.code, label: TYPES[r.code].label,
                                 count: r.count, pence: Number(r.pence) }));
  return {
    months: [...new Set(out.map((r) => r.month))],
    types: CODES.map((code) => ({ code, label: TYPES[code].label })),
    rows: out,
    total_pence: out.reduce((s, r) => s + r.pence, 0),
  };
}

module.exports = { TYPES, CODES, isNonFee, labelOf, presetKey, loadPresets, presetsFor,
                   markLine, RESTORE_CATEGORY_SQL, monthlySummary };
