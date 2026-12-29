'use strict';
// b373 (2026-10-01) — per-tenant branding for the newsletter renderer + AI
// prompts. Replaces the "Your Nursery, Ealing" literals that
// were baked into src/newsletter-renderer.js and src/routes/newsletter.js —
// every tenant (ladn, htps, demo_*) has its own `settings` rows already
// (same key/value table, scoped by Postgres search_path — see src/db/pool.js),
// this just reads them instead of a literal.
//
// Fallbacks here are deliberately generic (never "Your Nursery") — a tenant
// missing a setting should see an honest blank/placeholder, not another
// nursery's name.

const FALLBACK_NAME = 'Your Setting';
const FALLBACK_COLOUR_PRIMARY   = '#4a9abf';
const FALLBACK_COLOUR_SECONDARY = '#e07820';

function pick(s, ...keys) {
  for (const k of keys) {
    if (s[k] != null && String(s[k]).trim() !== '') return String(s[k]).trim();
  }
  return '';
}

async function getBranding(db) {
  const { rows } = await db.query(
    `SELECT key, value FROM settings WHERE key IN (
       'setting_name','nursery_name',
       'setting_address','nursery_address','address',
       'setting_phone','nursery_phone','phone',
       'setting_email','contact_email',
       'setting_website','website',
       'newsletter_footer_tags','established_year'
     )`
  );
  const s = {};
  rows.forEach(r => { s[r.key] = r.value; });

  const name = pick(s, 'setting_name', 'nursery_name') || FALLBACK_NAME;

  let footerTags = [];
  if (s.newsletter_footer_tags) {
    try {
      const parsed = JSON.parse(s.newsletter_footer_tags);
      if (Array.isArray(parsed)) footerTags = parsed.map(String).filter(Boolean).slice(0, 3);
    } catch { /* ignore malformed JSON, render no tags */ }
  }

  const branding = {
    name,
    address: pick(s, 'setting_address', 'nursery_address', 'address'),
    phone: pick(s, 'setting_phone', 'nursery_phone', 'phone'),
    email: pick(s, 'setting_email', 'contact_email'),
    website: pick(s, 'setting_website', 'website'),
    establishedYear: pick(s, 'established_year'),
    footerTags,
    colourPrimary: FALLBACK_COLOUR_PRIMARY,
    colourSecondary: FALLBACK_COLOUR_SECONDARY,
    logoUrl: null,
    fromRole: `Manager, ${name}`,
    managerName: null,
  };

  // The real manager's name, read fresh each time rather than a settings row —
  // this is `staff`, not `settings`, and it is the same per-tenant source every
  // other "who's the manager" query in this codebase already uses. Lets
  // renderNewsletter() default an unsigned newsletter's from-name to a real
  // person instead of the generic "The Team" (pre-b373 this was a hard-coded
  // "Nursery Manager" literal here specifically).
  try {
    const { rows: mgrRows } = await db.query(
      `SELECT TRIM(COALESCE(preferred_name, first_name) || ' ' || last_name) AS name
         FROM staff WHERE role IN ('admin','manager') AND is_active=true
         ORDER BY (role = 'admin') DESC, id LIMIT 1`
    );
    if (mgrRows[0] && mgrRows[0].name) branding.managerName = mgrRows[0].name;
  } catch { /* staff table shape may differ per tenant — from-name just stays generic */ }

  // wren_settings.branding (src/routes/it-settings.js) carries the one real
  // accent colour + logo the product has today — optional table, so this
  // tenant may not have it (demo schemas parity-copy ladn's DDL, but a fresh
  // tenant might not yet).
  try {
    const { rows: wsRows } = await db.query(`SELECT value FROM wren_settings WHERE key='branding'`);
    const b = wsRows[0] && wsRows[0].value;
    if (b && typeof b === 'object') {
      if (b.primary_color) branding.colourPrimary = b.primary_color;
      if (b.logo_url) branding.logoUrl = b.logo_url;
    }
  } catch { /* wren_settings may not exist in every schema — branding still works without it */ }

  return branding;
}

module.exports = { getBranding };
