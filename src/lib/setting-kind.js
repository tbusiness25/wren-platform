'use strict';
// b560 — the one place every statutory build reads to decide whether THIS process serves a
// SCHOOL (UPN, NC year, school census, CTF) or a NURSERY (EYFS form: arrival/departure times,
// absence reasons, the early years census). A schema is nursery or school by NAME as a default;
// `settings.setting_kind` ('school'|'nursery') overrides it without a code change (for a setting
// that doesn't match the naming convention, or a school with an attached nursery class that
// still needs the SCHOOL form overall); a data probe — any on-roll pupil whose NC year is above
// nursery-class — is the last-resort signal for a schema that is neither configured nor named
// clearly.
//
// schema() (src/db/connection.js) is resolved from PG_SCHEMA, which is fixed per CONTAINER, not
// per request — every edition's process serves exactly one schema — so this needs no req/tenant
// argument.

const { getPool } = require('../db/pool');
const { schema } = require('../db/connection');

// Schemas that are a SCHOOL by name. Everything else (ladn, demo_eyfs, childrenscorner,
// trydemo) defaults to nursery. htps/htps-ht variants are added defensively — they are ht's
// school schema under whichever name the demos branch gives it.
const SCHOOL_SCHEMAS = new Set(['demo_primary', 'demo_secondary', 'htps', 'ht']);

const _cache = new Map(); // schema name -> { kind, at }
const CACHE_MS = 60_000;

/**
 * @returns {Promise<'school'|'nursery'>}
 */
async function settingKind() {
  const s = schema();
  const cached = _cache.get(s);
  if (cached && (Date.now() - cached.at) < CACHE_MS) return cached.kind;

  let kind = SCHOOL_SCHEMAS.has(s) ? 'school' : 'nursery';

  try {
    const db = getPool();
    const { rows } = await db.query(`SELECT value FROM settings WHERE key='setting_kind'`).catch(() => ({ rows: [] }));
    const override = rows[0] && String(rows[0].value || '').trim().toLowerCase();
    if (override === 'school' || override === 'nursery') {
      kind = override;
    } else {
      // Data probe: an on-roll pupil with an NC year above nursery-class means the roll
      // includes compulsory-school-age pupils — this is a school, whatever the schema is named.
      const { rows: probe } = await db.query(
        `SELECT 1 FROM children
          WHERE is_active = true AND nc_year IS NOT NULL
            AND nc_year NOT IN ('N1','N2','E1','E2')
          LIMIT 1`
      ).catch(() => ({ rows: [] }));
      if (probe.length) kind = 'school';
    }
  } catch (e) {
    // keep the schema-name default
  }

  _cache.set(s, { kind, at: Date.now() });
  return kind;
}

function clearSettingKindCache() { _cache.clear(); }

module.exports = { settingKind, clearSettingKindCache, SCHOOL_SCHEMAS };
