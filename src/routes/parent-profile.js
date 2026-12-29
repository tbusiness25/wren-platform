'use strict';

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { isManagerRole } = require('../lib/email-allowlist');
const inboxAccess = require('../lib/inbox-access');
const parentConversation = require('../lib/parent-conversation');
const { recordAudit } = require('../utils/audit');

router.use(authenticate);
router.use((req, res, next) => {
  if (!isManagerRole(req.user)) return res.status(403).json({ error: 'Managers only' });
  // b593 review (17 Nov): Roost only — a family's whole email + message history never opens on Nest.
  if (req._portal !== 'admin') return res.status(403).json({ error: 'roost_only', message: 'Parent profiles open in Roost only.' });
  next();
});

async function loadContact(db, contactId) {
  const { rows } = await db.query(
    `SELECT id, primary_email, primary_phone, full_name, status, child_ids,
            relationship, address_line1, address_line2, town, postcode
       FROM contacts WHERE id = $1`, [contactId]);
  return rows[0] || null;
}

// GET /api/parent-profile/:contactId — header: identity, children, siblings
// (already the same list — child_ids holds every child this contact is
// parent/carer to), and any other parent/carer sharing a child.
router.get('/:contactId', async (req, res) => {
  const contactId = parseInt(req.params.contactId, 10);
  if (!Number.isInteger(contactId)) return res.status(400).json({ error: 'invalid id' });
  try {
    const db = getPool();
    const contact = await loadContact(db, contactId);
    if (!contact) return res.status(404).json({ error: 'Not found' });

    const childIds = contact.child_ids || [];
    const [{ rows: children }, { rows: otherParents }] = await Promise.all([
      childIds.length
        ? db.query(
            `SELECT c.id, c.first_name, c.last_name, c.date_of_birth, c.is_active,
                    COALESCE(r.display_name, r.name, c.room) AS room_name
               FROM children c LEFT JOIN rooms r ON r.id = c.room_id
              WHERE c.id = ANY($1::int[]) ORDER BY c.first_name`, [childIds])
        : { rows: [] },
      childIds.length
        ? db.query(
            `SELECT id, full_name, primary_email, primary_phone, relationship
               FROM contacts WHERE id != $1 AND child_ids && $2::int[]`, [contactId, childIds])
        : { rows: [] },
    ]);

    // b593: a profile view is a child-data view like any other — one audit row.
    recordAudit({ req, action: 'view', entity_type: 'contact', entity_id: contactId });

    res.json({ contact, children, other_parents: otherParents });
  } catch (e) {
    console.error('[parent-profile] get:', e.message);
    res.status(500).json({ error: 'Could not load this profile' });
  }
});

// GET /api/parent-profile/:contactId/timeline — every message, email and
// matched call across this parent's children, oldest first.
router.get('/:contactId/timeline', async (req, res) => {
  const contactId = parseInt(req.params.contactId, 10);
  if (!Number.isInteger(contactId)) return res.status(400).json({ error: 'invalid id' });
  try {
    const db = getPool();
    const allowed = await inboxAccess.allowedMailboxes(db, req.user.id);
    const items = await parentConversation.timelineForContact(db, contactId, allowed);
    res.json({ contact_id: contactId, items, total: items.length });
  } catch (e) {
    console.error('[parent-profile] timeline:', e.message);
    res.status(500).json({ error: 'Could not load this conversation' });
  }
});

// GET /api/parent-profile/:contactId/summary — cached local-model summary;
// ?force=1 regenerates. Never falls back to a cloud model (conversation-
// summary.js only calls src/lib/sovereign-model.js).
router.get('/:contactId/summary', async (req, res) => {
  const contactId = parseInt(req.params.contactId, 10);
  if (!Number.isInteger(contactId)) return res.status(400).json({ error: 'invalid id' });
  try {
    const db = getPool();
    const allowed = await inboxAccess.allowedMailboxes(db, req.user.id);
    const items = await parentConversation.timelineForContact(db, contactId, allowed);
    const out = await parentConversation.summary(db, contactId, items, {
      staffId: req.user.id, force: req.query.force === '1',
      mailboxKey: Array.isArray(allowed) ? allowed.slice().sort().join(',') : String(allowed || ''),
    });
    res.json(out);
  } catch (e) {
    console.error('[parent-profile] summary:', e.message);
    res.status(500).json({ error: 'Could not summarise this conversation' });
  }
});

// POST /api/parent-profile/:contactId/ask — body { question }. One audit row;
// no question/answer text is ever stored.
router.post('/:contactId/ask', async (req, res) => {
  const contactId = parseInt(req.params.contactId, 10);
  if (!Number.isInteger(contactId)) return res.status(400).json({ error: 'invalid id' });
  const question = String((req.body || {}).question || '').trim();
  if (!question) return res.status(400).json({ error: 'question required' });
  try {
    const db = getPool();
    const allowed = await inboxAccess.allowedMailboxes(db, req.user.id);
    const items = await parentConversation.timelineForContact(db, contactId, allowed);
    const out = await parentConversation.ask(db, contactId, items, question);
    recordAudit({ req, action: 'view', entity_type: 'contact_ask', entity_id: contactId });
    res.json(out);
  } catch (e) {
    console.error('[parent-profile] ask:', e.message);
    res.status(500).json({ error: 'Could not answer that' });
  }
});

module.exports = router;
