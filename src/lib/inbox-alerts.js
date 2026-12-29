'use strict';

const access = require('./inbox-access');
const sections = require('./inbox-sections');

const CATEGORY = 'inbox_urgent_email';

/** A gist that is safe to put in a chat history: one line, no body. */
function gist(email, card) {
  // The card's context is the model's summary of the facts, which is a better
  // gist than the subject — but it can name a child, so it is NOT used here.
  // The subject line is what the sender chose to put in a header, and the
  // classifier's own summary is a one-liner about the request, not its contents.
  const s = String(email.summary || email.subject || '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 120) : 'No subject.';
}

const OFFICIAL = [
  { body: 'DfE', domains: ['education.gov.uk', 'dfe.gov.uk'], name: /department for education|\bdfe\b/i },
  { body: 'Ofsted', domains: ['ofsted.gov.uk'], name: /ofsted/i },
  { body: 'Ealing Council', domains: ['ealing.gov.uk'], name: /\bealing\b/i },
  { body: 'HMRC', domains: ['hmrc.gov.uk'], name: /\bhmrc\b|revenue (and|&) customs/i },
];
const NOTIFY_SERVICE = 'notifications.service.gov.uk';   // GOV.UK Notify: one domain for every department, so the name decides
/** 'DfE' | 'Ofsted' | 'Ealing Council' | 'HMRC' | null. The address decides; a display name alone is never enough. */
function officialBody(email) {
  const [local, domain = ''] = String(email.from_email || '').trim().toLowerCase().replace(/>$/, '').split('@');
  const on = d => domain === d || domain.endsWith('.' + d);
  const hit = OFFICIAL.find(o => o.domains.some(on))
    || (on(NOTIFY_SERVICE) && OFFICIAL.find(o => o.name.test(`${email.from_name || ''} ${local.replace(/[._-]/g, ' ')}`)));
  return hit ? hit.body : null;
}
/** The automatic reply asks people to put URGENT in the subject. */
const markedUrgent = email => /\burgent\b/i.test(String(email.subject || ''));

/** Just the display name, or the local part of the address — never both. */
function senderLabel(email) {
  const name = String(email.from_name || '').trim();
  if (name && !/@/.test(name)) return name.slice(0, 60);
  const addr = String(email.from_email || '').trim();
  if (!addr) return 'an unknown sender';
  const at = addr.indexOf('@');
  return at > 0 ? `${addr.slice(0, at)}@…` : addr.slice(0, 40);
}

/**
 * Raise the alert for one email, if its section is one of the urgent ones.
 *
 * Best-effort by contract: it never throws into the poll loop, and a failure to
 * notify must never stop an email being stored.
 *
 * @returns {Promise<{alerted:boolean, reason?:string, recipients?:number}>}
 */
async function alertFor(db, email, card) {
  try {
    if (!email) return { alerted: false, reason: 'no_section' };
    // Someone whose alerts are on "away: official emails only" gets this one kind, and only for these emails.
    const awayIds = await require('./notification-rules').awayStaffIds(db);
    const official = awayIds.length ? officialBody(email) : null;
    let told = 0;
    if (official || (awayIds.length && markedUrgent(email))) {
      const managers = (await access.commsManagerIds(db)).map(Number);
      for (const id of awayIds.filter(i => managers.includes(i))) {
        const boxes = await access.allowedMailboxes(db, id);
        if (email.mailbox && !boxes.includes(email.mailbox)) continue;
        require('../services/notification-dispatcher').notify('official_email', 'staff', id,
          official ? `📧 ${official}` : `📧 Marked URGENT — ${senderLabel(email)}`, gist(email, card),
          { relatedTable: 'comms_email_queue', relatedId: email.id, link: `/hermes-inbox.html?email=${email.id}`, priority: 'high' });
        told++;
      }
    }
    if (!email.section) return { alerted: told > 0, recipients: told, reason: 'no_section' };
    const urgent = await sections.urgentSections(db);
    if (!urgent.includes(email.section)) return { alerted: told > 0, recipients: told, reason: 'section_not_urgent' };

    const ids = (await access.commsManagerIds(db)).filter(i => !(told && awayIds.includes(Number(i))));   // told already, above
    if (!ids.length) return { alerted: told > 0, recipients: told, reason: 'no_recipients' };

    // Only the people who may open THAT mailbox.
    const eligible = [];
    for (const id of ids) {
      const boxes = await access.allowedMailboxes(db, id);
      if (!email.mailbox || boxes.includes(email.mailbox)) eligible.push(id);
    }
    if (!eligible.length) return { alerted: false, reason: 'no_mailbox_grants' };

    let sectionLabel = email.section;
    try {
      const list = await sections.sectionList(db);
      const hit = list.find(s => s.key === email.section);
      if (hit) sectionLabel = hit.label;
    } catch (_) {}

    const { notify } = require('../services/notification-dispatcher');
    const title = `📧 ${sectionLabel} — ${senderLabel(email)}`;
    const body  = gist(email, card);
    for (const staffId of eligible) {
      notify(CATEGORY, 'staff', staffId, title, body, {
        relatedTable: 'comms_email_queue',
        relatedId: email.id,
        link: `/hermes-inbox.html?email=${email.id}`,
        priority: email.section === 'parents' ? 'high' : 'normal',
      });
    }
    return { alerted: true, recipients: eligible.length, section: email.section };
  } catch (e) {
    console.error('[inbox-alerts] alert failed:', e.message);
    return { alerted: false, reason: e.message };
  }
}

module.exports = { CATEGORY, alertFor, gist, senderLabel, officialBody, markedUrgent };
