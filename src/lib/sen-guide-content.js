'use strict';
// b609 (2026-11-20) — the SEN/EHCP guide's one content source, read by BOTH
// src/routes/sen-guide.js (staff, via the EY tablet) and src/routes/parents.js
// (families, via /welcome/sen-help). Same JSON file, two tones per section
// (`family` / `staff`), never edited separately — see src/content/sen-guide/
// sen-guide.json's own header for how to update the text.
//
// The Local Offer section is per-setting: {{LA_NAME}} etc. placeholders in the
// JSON are filled from settings at request time, so a different Wren
// customer in a different authority sees their own council, not Ealing's.

const fs = require('fs');
const path = require('path');

const CONTENT_PATH = path.join(__dirname, '../content/sen-guide/sen-guide.json');
let _cache = null;

function loadRaw() {
  if (!_cache) _cache = JSON.parse(fs.readFileSync(CONTENT_PATH, 'utf8'));
  return _cache;
}

// settings.key -> {{TOKEN}} name used in the JSON
const LA_SETTINGS = {
  LA_NAME: 'local_authority',
  LOCAL_OFFER_URL: 'sen_local_offer_url',
  SENDIASS_NAME: 'sen_sendiass_name',
  SENDIASS_URL: 'sen_sendiass_url',
  PARENT_FORUM_NAME: 'sen_parent_forum_name',
  PARENT_FORUM_URL: 'sen_parent_forum_url',
  SHORT_BREAKS_URL: 'sen_short_breaks_url',
};
// Only used if a setting is blank even after the b609 migration seeds it —
// e.g. a brand-new tenant on a fresh schema.
const LA_FALLBACK = {
  LA_NAME: 'your local authority', LOCAL_OFFER_URL: '#',
  SENDIASS_NAME: 'your local SENDIASS', SENDIASS_URL: '#',
  PARENT_FORUM_NAME: 'your local parent carer forum', PARENT_FORUM_URL: '#',
  SHORT_BREAKS_URL: '#',
};

async function loadLaVars(db) {
  const keys = Object.values(LA_SETTINGS);
  const { rows } = await db.query(
    `SELECT key, value FROM settings WHERE key = ANY($1::text[])`, [keys]);
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const vars = {};
  for (const [token, settingKey] of Object.entries(LA_SETTINGS)) {
    const v = byKey.get(settingKey);
    vars[token] = (v && String(v).trim()) || LA_FALLBACK[token];
  }
  return vars;
}

function fillPlaceholders(text, vars) {
  if (!text) return text;
  let out = text;
  for (const [token, value] of Object.entries(vars)) {
    out = out.split('{{' + token + '}}').join(value);
  }
  return out;
}

// audience: 'staff' | 'family'. Staff sees every section (incl. staff_only);
// family never sees a staff_only section at all, not even the title.
async function getGuide(db, audience) {
  const raw = loadRaw();
  const vars = await loadLaVars(db);
  const isStaff = audience === 'staff';

  const sections = raw.sections
    .filter((s) => isStaff || !s.staff_only)
    .map((s) => ({
      id: s.id,
      icon: s.icon,
      title: fillPlaceholders(isStaff ? (s.title_staff || s.title_family) : (s.title_family || s.title_staff), vars),
      body: fillPlaceholders(isStaff ? s.staff : s.family, vars),
      staff_only: !!s.staff_only,
      sources: s.sources || [],
    }));

  return {
    jurisdiction: raw.meta.jurisdiction,
    last_checked: raw.meta.last_checked,
    reform_notice: raw.meta.reform_notice[audience] || raw.meta.reform_notice.family,
    sections,
    printables: raw.printables,
  };
}

module.exports = { getGuide };
