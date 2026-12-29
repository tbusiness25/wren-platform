'use strict';
/**
 * The setting's own name in words the server writes (26 Dec 2026, task 784).
 *
 * Your Nursery' name and address are typed into printed pages, calendars and the assistant's instructions. For schema ladn ownName() gives
 * the words back untouched. Any other setting gets its own name and address from its settings (read again every five minutes); until they
 * are read, the first moment after a start, it says "the nursery". Never another setting's name.
 */
const { schema } = require('../db/connection');
const own = { name: '', address: '', at: 0 };

async function load(db) {
  own.at = Date.now();
  try {
    const { rows } = await (db || require('../db/pool').getPool()).query(
      "SELECT key, value FROM settings WHERE key IN ('nursery_name','invoice_nursery_name','nursery_address','invoice_nursery_address','school_name')");
    const m = Object.fromEntries(rows.map(r => [r.key, String(r.value || '').trim()]));
    own.name = m.nursery_name || m.invoice_nursery_name || m.school_name || ''; own.address = m.nursery_address || m.invoice_nursery_address || '';
  } catch (_) { /* no settings to read: "the nursery" stands */ }
}

function ownName(text) {
  if (schema() === 'ladn' || !text) return text;
  if (Date.now() - own.at > 5 * 60e3) load();
  const name = own.name || 'the nursery';
  return String(text)
    .replace(/123 Example Lane(?:, Ealing)?, AB1 2CD/g, () => own.address)
    .replace(/Your Nursery(?: Day)?(?: Nursery)?/g, () => name)
    .replace(/,? in Ealing(?:, (?:West London|England))?|, Ealing\b/g, '')
    .replace(/Nursery Manager, Manager/g, 'the Manager').replace(/ \(the owner\)/g, '')
    .replace(/(Safeguarding Lead), the deputy(?: \(Deputy Manager\))?/g, '$1')
    .replace(/DSL, the deputy\b|DSL \(the deputy\)/g, 'DSL').replace(/\bthe deputy\b/g, 'the DSL');
}

if (schema() !== 'ladn' && process.env.PG_HOST) setImmediate(load);
module.exports = { ownName, load };
