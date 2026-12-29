'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const A = require('./send-audience');
const { FORMS } = require('./send-draft');
const { SAFEGUARD_RE } = require('./safeguarding-keywords');

const CHANNELS = Object.freeze([
  { key: 'staff_notice', label: 'Staff app notice', for: 'staff', what: 'On the staff noticeboard. Each person taps to say they have read it.' },
  { key: 'parents_app', label: 'Parents app post', for: 'parents', what: 'A message in each family’s app, with the bell and a push if they have chosen one.' },
  { key: 'email', label: 'Email', for: 'any', what: 'Parents, waiting list and enquiries by email. Staff email follows Wren’s staff email setting.' },
  { key: 'push', label: 'Bell and push', for: 'staff', what: 'A bell in the staff app, and a push for staff who have turned it on.' },
  { key: 'letter_pdf', label: 'Printed letter (PDF)', for: 'any', what: 'A PDF on the nursery letterhead to print. Nothing is sent.' },
  { key: 'newsletter', label: 'Newsletter section', for: 'any', what: 'Saved into a draft newsletter. It goes out when that newsletter does.' },
]);
const PLACES = Object.freeze([
  { key: 'policies', label: 'Policies', what: 'Filed as a draft policy. It is not live until you publish it in Policies; staff are then asked to acknowledge it.' },
  { key: 'paperwork', label: 'Paperwork store', what: 'A copy in the Paperwork store, in the folder you choose.' },
  { key: 'handbook', label: 'Staff handbook', what: 'Adds a task to put it in the next version of the handbook.' },
  { key: 'illness_tracker', label: 'Illness tracker', what: 'Linked to an illness on the Illness rules page. The rule itself is not changed.' },
]);
const NEEDS = ['toby', 'clare', 'either', 'both'];
const OPEN = ['draft', 'held', 'waiting_review'];
const bad = (status, message, extra) => Object.assign(new Error(message), { status, extra });
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);

// ── reading ──────────────────────────────────────────────────────────────────────────────────────
const COLS = `id, title, form, body, source_name, (source_text IS NOT NULL) AS has_source, preset, channels, audience, resolved, resolved_at, file_to, status,
  wait_for_id, needs, safeguarding, noticeboard_post_id, policy_id, made_by, created_by, created_at, updated_at, submitted_at, released_at, approved_by, approved_at, sent_at, sent_result, closed_reason`;

async function row(db, id) {
  const { rows: [r] } = await db.query(`SELECT ${COLS} FROM send_items WHERE id = $1`, [Number(id) || 0]);
  return r || null;
}
async function filesOf(db, id) {
  return (await db.query('SELECT id, kind, name, mime, size_bytes FROM send_item_files WHERE item_id = $1 ORDER BY id', [id])).rows;
}
async function filingsOf(db, id) {
  return (await db.query('SELECT place, ref_table, ref_id, note, filed_at FROM send_filings WHERE item_id = $1 ORDER BY id', [id])).rows;
}

/** For an item that waits for another: has everyone read the first one? Counts and ids only. */
async function holdState(db, item) {
  if (!item.wait_for_id) return null;
  const first = await row(db, item.wait_for_id);
  if (!first) return { ready: false, text: 'The one it was waiting for is no longer there.', first_id: item.wait_for_id };
  const base = { first_id: Number(first.id), first_title: first.title, first_status: first.status };
  if (first.status === 'not_sending') return Object.assign(base, { ready: false, text: `“${clip(first.title, 60)}” was not sent, so this one is still held. Open it to send it on its own.` });
  if (first.status !== 'sent' || !first.noticeboard_post_id) return Object.assign(base, { ready: false, text: `Waiting for “${clip(first.title, 60)}” to be approved and sent to staff first.` });
  const { rows: [c] } = await db.query(`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE EXISTS (SELECT 1 FROM staff_noticeboard_reads r WHERE r.post_id = p.post_id AND r.staff_id = p.staff_id))::int AS read,
           COALESCE(array_agg(p.staff_id ORDER BY p.staff_id) FILTER (WHERE NOT EXISTS (SELECT 1 FROM staff_noticeboard_reads r WHERE r.post_id = p.post_id AND r.staff_id = p.staff_id)), '{}') AS unread_ids
      FROM staff_noticeboard_recipients p JOIN staff s ON s.id = p.staff_id AND s.is_active = true
     WHERE p.post_id = $1`, [first.noticeboard_post_id]);
  const left = c.total - c.read;
  return Object.assign(base, { ready: c.total > 0 && left === 0, total: c.total, read: c.read, unread_staff_ids: c.unread_ids,
    text: c.total === 0 ? 'Nobody was sent the first one, so there is nothing to wait for.' : left === 0 ? `All ${c.total} staff have read it.` : `Waiting for ${left} of ${c.total} staff to read “${clip(first.title, 50)}”.` });
}

/** Move every held item whose first message has been read by everyone on to the review queue. */
async function releaseHeld(db) {
  const { rows } = await db.query(`SELECT ${COLS} FROM send_items WHERE status = 'held' ORDER BY id`);
  const released = [];
  for (const it of rows) {
    const h = await holdState(db, it);
    if (h && h.ready) {
      const u = await db.query(`UPDATE send_items SET status = 'waiting_review', released_at = now(), updated_at = now() WHERE id = $1 AND status = 'held' RETURNING id`, [it.id]);
      if (u.rows.length) released.push(Number(it.id));
    }
  }
  return released;
}

async function shape(db, r, { full = false } = {}) {
  const out = Object.assign({}, r, { id: Number(r.id), wait_for_id: r.wait_for_id ? Number(r.wait_for_id) : null });
  out.hold = r.status === 'held' || r.wait_for_id ? await holdState(db, r) : null;
  if (full) { out.files = await filesOf(db, r.id); out.filings = await filingsOf(db, r.id); }
  out.where = r.status === 'draft' ? 'Draft: not on the review queue yet'
    : r.status === 'held' ? (out.hold ? out.hold.text : 'Held')
    : r.status === 'waiting_review' ? `Waiting for ${r.needs === 'either' ? 'the owner or the office manager' : r.needs === 'both' ? 'the owner and the office manager' : r.needs === 'clare' ? 'the office manager' : 'the owner'} to approve it in To review`
    : r.status === 'sent' ? 'Sent' : `Not sending${r.closed_reason ? ': ' + r.closed_reason : ''}`;
  return out;
}
async function get(db, id) {
  const r = await row(db, id); if (!r) throw bad(404, 'That one is no longer there.');
  const out = await shape(db, r, { full: true });
  out.source_text = (await db.query('SELECT source_text FROM send_items WHERE id = $1', [r.id])).rows[0].source_text || '';
  return out;
}
async function list(db) {
  await releaseHeld(db);
  const { rows } = await db.query(`SELECT ${COLS} FROM send_items WHERE status = ANY($1) OR updated_at > now() - interval '30 days' ORDER BY (status = ANY($1)) DESC, updated_at DESC LIMIT 100`, [OPEN]);
  const out = []; for (const r of rows) out.push(await shape(db, r));
  return out;
}

// ── checks every item passes before it can wait for approval ────────────────────────────────────
/** A child's first name next to their last name in words that go out: a count, never the names. */
async function fullNamesIn(db, text) {
  const t = ' ' + String(text || '').toLowerCase().replace(/[^a-zÀ-ɏ'’-]+/g, ' ') + ' ';
  let rows = [];
  try { rows = (await db.query(`SELECT lower(first_name) AS f, lower(COALESCE(preferred_name,'')) AS p, lower(last_name) AS l FROM children WHERE COALESCE(is_demo,false) = false AND first_name IS NOT NULL AND last_name IS NOT NULL`)).rows; } catch (_) { return 0; }
  let n = 0;
  for (const c of rows) {
    const l = c.l.replace(/[^a-zÀ-ɏ'’-]+/g, ' ').trim(); if (l.length < 2) continue;
    for (const first of [c.f, c.p]) { const f = String(first || '').replace(/[^a-zÀ-ɏ'’-]+/g, ' ').trim(); if (f.length >= 2 && t.includes(` ${f} ${l} `)) { n++; break; } }
  }
  return n;
}
function isSafeguarding(item) { return item.form === 'safeguarding-letter' || SAFEGUARD_RE.test(`${item.title}\n${item.body}`); }

function cleanChannels(list) { return [...new Set((Array.isArray(list) ? list : []).map(String))].filter((k) => CHANNELS.some((c) => c.key === k)); }
function cleanPlaces(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const key = String((p && p.place) || p || ''); if (!PLACES.some((x) => x.key === key) || out.some((o) => o.place === key)) continue;
    const o = { place: key };
    if (p && p.category) o.category = String(p.category).slice(0, 60);
    if (p && p.subfolder) o.subfolder = String(p.subfolder).slice(0, 120);
    if (p && p.condition_key) o.condition_key = String(p.condition_key).slice(0, 60);
    out.push(o);
  }
  return out;
}

// ── writing ──────────────────────────────────────────────────────────────────────────────────────
/** Create or change a draft. Words can be changed while it waits; the review queue then asks for a fresh read. */
async function save(db, user, id, b = {}) {
  const cur = id ? await row(db, id) : null;
  if (id && !cur) throw bad(404, 'That one is no longer there.');
  if (cur && !OPEN.includes(cur.status)) throw bad(409, 'This one has already been dealt with. Start a new one.');
  const v = (k, d) => (b[k] !== undefined ? b[k] : cur ? cur[k] : d);
  const title = clip(v('title', ''), 160);
  if (!title) throw bad(400, 'Give it a title.');
  const form = FORMS[v('form', 'notice')] ? v('form', 'notice') : 'notice';
  const body = String(v('body', '') || '').slice(0, 200000);
  const channels = cleanChannels(v('channels', []));
  const audience = A.clean(v('audience', {}));
  const fileTo = cleanPlaces(v('file_to', []));
  const needs = NEEDS.includes(v('needs', 'toby')) ? v('needs', 'toby') : 'toby';
  const safeguarding = isSafeguarding({ form, title, body });
  const sourceText = b.source_text !== undefined ? (String(b.source_text || '').slice(0, 400000) || null) : undefined;
  if (cur) {
    await db.query(`UPDATE send_items SET title=$2, form=$3, body=$4, channels=$5, audience=$6, file_to=$7, needs=$8, safeguarding=$9, preset=COALESCE($10, preset),
        source_text = CASE WHEN $11::boolean THEN $12 ELSE source_text END, source_name = COALESCE($13, source_name), updated_at = now() WHERE id = $1`,
    [cur.id, title, form, body, channels, JSON.stringify(audience), JSON.stringify(fileTo), needs, safeguarding, b.preset || null, sourceText !== undefined, sourceText === undefined ? null : sourceText, b.source_name || null]);
    return get(db, cur.id);
  }
  const { rows: [n] } = await db.query(`INSERT INTO send_items (title, form, body, channels, audience, file_to, needs, safeguarding, preset, source_text, source_name, made_by, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
  [title, form, body, channels, JSON.stringify(audience), JSON.stringify(fileTo), needs, safeguarding, b.preset || null, sourceText || null, b.source_name || null, clip(b.made_by || (user && user.name) || 'A manager', 80), (user && user.id) || null]);
  return get(db, n.id);
}

async function addFile(db, id, { kind, name, mime, data }) {
  const cur = await row(db, id); if (!cur) throw bad(404, 'That one is no longer there.');
  if (!OPEN.includes(cur.status)) throw bad(409, 'This one has already been dealt with.');
  if (!Buffer.isBuffer(data) || !data.length) throw bad(400, 'That file is empty.');
  if (data.length > 10 * 1024 * 1024) throw bad(413, 'That file is over 10 MB.');
  const k = kind === 'source' ? 'source' : 'attachment';
  if (k === 'source') await db.query(`DELETE FROM send_item_files WHERE item_id = $1 AND kind = 'source'`, [id]);   // this module's own table: one source document per item
  const safe = String(name || 'document').replace(/[^\w. ()-]/g, '_').slice(0, 120);
  const { rows: [f] } = await db.query('INSERT INTO send_item_files (item_id, kind, name, mime, size_bytes, data) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, kind, name, mime, size_bytes', [id, k, safe, mime || null, data.length, data]);
  await db.query('UPDATE send_items SET updated_at = now() WHERE id = $1', [id]);
  return f;
}
async function removeFile(db, id, fileId) {
  const cur = await row(db, id); if (!cur || !OPEN.includes(cur.status)) throw bad(409, 'This one has already been dealt with.');
  await db.query('DELETE FROM send_item_files WHERE id = $1 AND item_id = $2', [Number(fileId) || 0, id]);   // this module's own table
  return { ok: true };
}
async function fileData(db, id, fileId) {
  const { rows: [f] } = await db.query('SELECT name, mime, data FROM send_item_files WHERE id = $1 AND item_id = $2', [Number(fileId) || 0, Number(id) || 0]);
  return f || null;
}

/** Why this item cannot wait for approval yet. Empty list = it can. */
async function problems(db, item, resolved, { forApproval = false } = {}) {
  const p = [];
  const ch = new Set(item.channels || []);
  const g = (resolved && resolved.groups) || {};
  if (!String(item.body || '').trim()) p.push('There are no words yet.');
  if (/\[CHECK/i.test(item.body || '')) p.push(forApproval ? 'It still has a [CHECK] note in it. Fill it in or take it out first.' : null);
  if (!ch.size) p.push('Choose how it goes.');
  const people = ch.has('staff_notice') || ch.has('parents_app') || ch.has('email') || ch.has('push');
  if (people && !Object.keys(g).length) p.push('Choose who it goes to.');
  if (ch.has('staff_notice') && !(g.staff && g.staff.count)) p.push('A staff app notice needs some staff in “Who”.');
  if (ch.has('parents_app') && !(g.parents && g.parents.families)) p.push('A parents app post needs some families in “Who”.');
  if (ch.has('push') && !(g.staff && g.staff.count)) p.push('Bell and push is for staff: add some staff in “Who”, or untick it. (Parents get their bell and push with the app post.)');
  if (g.staff && g.staff.count && people && !ch.has('staff_notice') && !ch.has('push') && !ch.has('email')) p.push('Staff are chosen but nothing is ticked that reaches staff.');
  if (g.parents && g.parents.families && people && !ch.has('parents_app') && !ch.has('email')) p.push('Parents are chosen but nothing is ticked that reaches parents.');
  if ((g.waiting_list || g.enquiries) && !ch.has('email')) p.push('The waiting list and enquiries can only be reached by email: tick Email.');
  if (people && await fullNamesIn(db, `${item.title}\n${item.body}`)) p.push('The words contain a child’s full name. Take it out: a message to a group must never name a child.');
  return p.filter(Boolean);
}

/** Put it forward: on to the review queue, or held until another item has been read by everyone. */
async function submit(db, user, id, { wait_for_id = null } = {}) {
  const cur = await row(db, id); if (!cur) throw bad(404, 'That one is no longer there.');
  if (!['draft', 'held'].includes(cur.status)) throw bad(409, cur.status === 'waiting_review' ? 'It is already waiting for approval.' : 'This one has already been dealt with.');
  if (cur.safeguarding) throw bad(422, 'This reads as a safeguarding letter. Wren does not send those. Check it with the designated safeguarding lead, then print or copy it and send it yourself.');
  const resolved = A.strip(await A.resolve(db, cur.audience));
  const probs = await problems(db, cur, resolved);
  if (probs.length) throw bad(422, probs[0], { problems: probs });
  let waitId = wait_for_id ? Number(wait_for_id) : null;
  if (waitId) {
    if (waitId === Number(cur.id)) throw bad(400, 'It cannot wait for itself.');
    const first = await row(db, waitId);
    if (!first || !OPEN.concat('sent').includes(first.status)) throw bad(400, 'The one to wait for is not there, or was not sent.');
    if (!(first.channels || []).includes('staff_notice')) throw bad(422, 'The first one must go as a staff app notice, because that is how Wren knows who has read it.');
    if (first.wait_for_id && Number(first.wait_for_id) === Number(cur.id)) throw bad(400, 'Those two would be waiting for each other.');
  }
  await db.query(`UPDATE send_items SET status = $2, wait_for_id = $3, resolved = $4, resolved_at = now(), submitted_at = now(), updated_at = now(), closed_reason = NULL WHERE id = $1`,
    [cur.id, waitId ? 'held' : 'waiting_review', waitId, JSON.stringify(resolved)]);
  const filed = await fileIt(db, await row(db, cur.id), user).catch((e) => [{ place: 'error', note: e.message }]);
  if (waitId) await releaseHeld(db);
  return Object.assign(await get(db, cur.id), { filed_now: filed });
}

/** Back to a draft (from held or waiting). */
async function takeBack(db, id) {
  // also clears a claim left by a send that failed part-way, so a person can look, fix and put it forward again
  const u = await db.query(`UPDATE send_items SET status = 'draft', approved_by = NULL, approved_at = NULL, updated_at = now() WHERE id = $1 AND status IN ('held','waiting_review') RETURNING id`, [Number(id) || 0]);
  if (!u.rows.length) throw bad(409, 'It is not waiting, so there is nothing to take back.');
  return get(db, id);
}
async function notSending(db, id, reason) {
  const u = await db.query(`UPDATE send_items SET status = 'not_sending', closed_reason = $2, updated_at = now() WHERE id = $1 AND status = ANY($3) RETURNING id`, [Number(id) || 0, clip(reason || '', 300) || null, OPEN]);
  if (!u.rows.length) throw bad(409, 'This one has already been dealt with.');
  return get(db, id);
}

// ── filing a copy in Wren (internal: nothing reaches a person) ──────────────────────────────────
const PAPERWORK_BASE = () => process.env.PAPERWORK_BASE || path.join(process.env.UPLOADS_DIR || '/app/uploads', 'paperwork');

async function fileIt(db, item, user) {
  const done = [];
  const uid = (user && user.id) || item.created_by || null;
  for (const want of item.file_to || []) {
    const { rows: [had] } = await db.query('SELECT 1 FROM send_filings WHERE item_id = $1 AND place = $2', [item.id, want.place]);
    if (had) continue;
    let ref = { table: null, id: null, note: null };
    const words = (await db.query('SELECT source_text FROM send_items WHERE id = $1', [item.id])).rows[0].source_text || item.body;
    if (want.place === 'policies') {
      const { rows: [p] } = await db.query(`INSERT INTO policies (title, content, category, is_active, requires_acknowledgment, version_label)
          VALUES ($1,$2,$3,false,true,$4) RETURNING id`, [item.title, words, want.category || 'Health', 'Draft from Send']);
      await db.query('UPDATE send_items SET policy_id = $2 WHERE id = $1', [item.id, p.id]);
      ref = { table: 'policies', id: p.id, note: 'Draft policy, not live. Publish it in Policies; staff are then asked to acknowledge it.' };
    } else if (want.place === 'paperwork') {
      const category = want.category || 'policies';
      const { rows: [okCat] } = await db.query('SELECT 1 FROM paperwork_categories WHERE key = $1', [category]);
      if (!okCat) throw bad(400, `There is no Paperwork folder called “${category}”.`);
      const { rows: [src] } = await db.query(`SELECT name, mime, data FROM send_item_files WHERE item_id = $1 AND kind = 'source' ORDER BY id DESC LIMIT 1`, [item.id]);
      const bytes = src ? src.data : Buffer.from(`# ${item.title}\n\n${words}\n`, 'utf8');
      const name = src ? src.name : `${item.title.replace(/[^\w ()-]/g, '').trim().slice(0, 80) || 'document'}.md`;
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      const { rows: [dupe] } = await db.query('SELECT id FROM paperwork_documents WHERE sha256 = $1', [digest]);
      if (dupe) ref = { table: 'paperwork_documents', id: dupe.id, note: 'Already in the Paperwork store.' };
      else {
        const now = new Date();
        const dir = path.join(PAPERWORK_BASE(), String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'));
        fs.mkdirSync(dir, { recursive: true });
        const finalPath = path.join(dir, digest + (path.extname(name).toLowerCase() || '.md'));
        fs.writeFileSync(finalPath, bytes);
        const { rows: [d] } = await db.query(`INSERT INTO paperwork_documents (sha256, filename, stored_path, mime, size_bytes, uploaded_by, status, category, subfolder, title, notes)
            VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8,$9,$10) RETURNING id`,
        [digest, name, finalPath, src ? src.mime : 'text/markdown', bytes.length, uid, category, want.subfolder || null, item.title, `Filed from Send (item ${item.id}).`]);
        await db.query(`INSERT INTO paperwork_jobs (document_id, stage) VALUES ($1,'extract')`, [d.id]).catch(() => {});
        await db.query(`INSERT INTO paperwork_audit (document_id, action, staff_id, detail) VALUES ($1,'uploaded',$2,$3::jsonb)`, [d.id, uid, JSON.stringify({ source: 'send_module', send_item: Number(item.id) })]).catch(() => {});
        ref = { table: 'paperwork_documents', id: d.id, note: `In the Paperwork store, folder “${category}”.` };
      }
    } else if (want.place === 'handbook') {
      const { rows: [t] } = await db.query(`INSERT INTO tasks (title, description, status, owner_staff_id, created_by, source, source_ref, tags)
          VALUES ($1,$2,'open',$3,$3,'send_module',$4,$5) RETURNING id`,
      [`Add to the staff handbook: ${clip(item.title, 100)}`, `From Send (item ${item.id}). Put this into the next version of the staff handbook, then publish the handbook so staff are asked to read it.`, uid, `send:${item.id}:handbook`, ['send']]);
      ref = { table: 'tasks', id: t.id, note: 'A task to add it to the next handbook version.' };
    } else if (want.place === 'illness_tracker') {
      const key = want.condition_key || '';
      const { rows: [c] } = await db.query('SELECT key, name FROM infection_conditions WHERE key = $1', [key]).catch(() => ({ rows: [] }));
      if (!c) throw bad(400, 'Choose which illness to link it to.');
      ref = { table: 'infection_conditions', id: null, note: `Linked to “${c.name}” (${c.key}). The rule itself was not changed.` };
    }
    await db.query('INSERT INTO send_filings (item_id, place, ref_table, ref_id, note, filed_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (item_id, place) DO NOTHING', [item.id, want.place, ref.table, ref.id, ref.note, uid]);
    done.push({ place: want.place, ref_table: ref.table, ref_id: ref.id, note: ref.note });
  }
  return done;
}

// ── the words as people will get them ───────────────────────────────────────────────────────────
function htmlOf(item) {
  const paras = String(item.body || '').trim().split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:620px">${paras}<p style="margin:22px 0 0;font-size:12px;color:#666">Your Nursery, 123 Example Lane, London AB1 2CD</p></div>`;
}
async function letterPdf(db, id) {
  const item = await row(db, id); if (!item) throw bad(404, 'That one is no longer there.');
  const { renderLetterPdf } = require('./letter-pdf');
  // rc7: release has no ./letter-merge (b566, the schools' letters build). For a nursery that module hands
  // straight on to casework-letters' settingIdentity, so use that when it is absent.
  const { settingIdentity } = (() => { try { return require('./letter-merge'); } catch (_) { return require('./casework-letters'); } })();
  const today = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date());
  return renderLetterPdf({ title: item.title, body_md: item.body, setting: await settingIdentity(db), meta: today });
}

// ── sending: only ever called after a person has approved it on the review queue ────────────────
const NB_UPLOAD_BASE = () => (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'noticeboard') : path.join(__dirname, '../../data/ladn/uploads/noticeboard'));
function realSenders() {
  return {
    createPost: (db, o) => require('../routes/staff-noticeboard').createPost(db, o),
    notify: (...a) => require('../services/notification-dispatcher').notify(...a),
    sendEmail: (to, subject, html, type, att) => require('./notifications').sendEmailDetailed(to, subject, html, type, att),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
    // one thread per family: the same two rows routes/messages.js /broadcast writes
    postToFamily: async (db, childId, item, staffId, families) => {
      const { rows: [t] } = await db.query(`INSERT INTO message_threads (child_id, subject, recipient_type, last_message_at, broadcast_target, broadcast_recipient_count)
          VALUES ($1,$2,'nursery',NOW(),$3,$4) RETURNING id`, [childId, item.title, `send:${item.id}`, families]);
      await db.query(`INSERT INTO messages (thread_id, sender_type, sender_id, body) VALUES ($1,'staff',$2,$3)`, [t.id, staffId, item.body]);
      return t.id;
    },
  };
}

/**
 * @param only  optional list of channels to carry out (tests use ['staff_notice'], which never leaves Wren)
 * @param senders  tests pass fakes; otherwise the real ones above
 */
async function dispatch(db, id, user, { only = null, senders = null } = {}) {
  const S = senders || realSenders();
  const item = await row(db, id);
  if (!item || item.status !== 'waiting_review' || item.sent_at) throw bad(409, 'It is not waiting for approval, or it has already gone.');
  if (item.safeguarding) throw bad(422, 'Wren does not send safeguarding letters.');
  const resolved = await A.resolve(db, item.audience, { withEmails: true });
  const probs = await problems(db, item, resolved, { forApproval: true });
  if (probs.length) throw bad(422, probs[0], { problems: probs });
  // the claim: only one approval can ever carry an item out
  const claim = await db.query(`UPDATE send_items SET approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $1 AND status = 'waiting_review' AND sent_at IS NULL AND approved_at IS NULL RETURNING id`, [Number(id) || 0, (user && user.id) || null]);
  if (!claim.rows.length) throw bad(409, 'It is not waiting for approval, or it has already gone.');
  const ch = new Set((item.channels || []).filter((k) => !only || only.includes(k)));
  const g = resolved.groups;
  const staffIds = (g.staff && g.staff.staff_ids) || [];
  const files = (await db.query(`SELECT name, mime, data FROM send_item_files WHERE item_id = $1 AND kind = 'attachment' ORDER BY id`, [item.id])).rows;
  const result = { channels: {}, at: new Date().toISOString() };
  const preview = clip(item.body, 200);

  if (ch.has('staff_notice') && staffIds.length) {
    const post = await S.createPost(db, { title: item.title, body: item.body, authorStaffId: (user && user.id) || item.created_by || 1, recipientStaffIds: staffIds,
      pinned: true });   // b761 (task 2184): pinned, so wren-notice-popup.js shows it over Nest until each person taps "Got it"
    const doc = files.find((f) => /pdf|image\//.test(f.mime || '')) || files[0];
    if (doc && post && post.id) {
      try {
        const dir = path.join(NB_UPLOAD_BASE(), String(post.id)); fs.mkdirSync(dir, { recursive: true });
        const fname = doc.name.replace(/[^\w.-]/g, '_');
        fs.writeFileSync(path.join(dir, fname), doc.data);
        await db.query('UPDATE staff_noticeboard_posts SET attachment_path = $2, attachment_mime = $3 WHERE id = $1', [post.id, `/api/staff-noticeboard/${post.id}/attachment/${fname}`, doc.mime || 'application/octet-stream']);
      } catch (e) { result.channels.staff_notice_attachment = { error: e.message }; }
    }
    await db.query('UPDATE send_items SET noticeboard_post_id = $2 WHERE id = $1', [item.id, post.id]);
    result.channels.staff_notice = { post_id: post.id, staff: staffIds.length };
  }
  if (staffIds.length && (ch.has('push') || ch.has('email'))) {
    // 'staff_notice_newsletter' is the one staff category that may be emailed, and only while Wren's staff
    // email switch is on; 'send_notice' is unclassified, so it can never become an email.
    const category = ch.has('email') ? 'staff_notice_newsletter' : 'send_notice';
    for (const sid of staffIds) S.notify(category, 'staff', sid, item.title, preview, { link: '/noticeboard.html', relatedTable: 'send_items', relatedId: Number(item.id) });
    result.channels.staff_bell = { staff: staffIds.length, category };
  }
  if (ch.has('parents_app') && g.parents && g.parents.family_child_ids.length) {
    let threads = 0;
    for (const childId of g.parents.family_child_ids) {
      await S.postToFamily(db, childId, item, (user && user.id) || item.created_by || 1, g.parents.family_child_ids.length);
      S.notify('message_received', 'parent', childId, 'New message from Your Nursery', preview, { relatedTable: 'children', relatedId: childId, link: '/messages.html' });
      threads++;
    }
    result.channels.parents_app = { families: threads };
  }
  if (ch.has('email')) {
    const to = new Set();
    for (const k of ['parents', 'waiting_list', 'enquiries']) for (const e of (g[k] && g[k]._emails) || []) to.add(e);
    const html = htmlOf(item);
    const att = files.map((f) => ({ filename: f.name, content: f.data, contentType: f.mime || 'application/octet-stream' }));
    let ok = 0; let failed = 0;
    for (const e of to) {
      try { const r = await S.sendEmail(e, item.title, html, 'send_module', att.length ? att : undefined); if (r && r.ok) ok++; else failed++; }
      catch (_) { failed++; }
      await S.pause(400);
    }
    result.channels.email = { addresses: to.size, sent: ok, not_sent: failed };
  }
  await db.query(`UPDATE send_items SET status = 'sent', sent_at = now(), sent_result = $2, resolved = $3, resolved_at = now(), updated_at = now() WHERE id = $1`, [item.id, JSON.stringify(result), JSON.stringify(A.strip(resolved))]);
  return result;
}

function fingerprintOf(item, files) {
  return sha([item.title, item.body, item.channels, item.audience, item.needs, (files || []).map((f) => [f.kind, f.name, f.size_bytes])]);
}

module.exports = { CHANNELS, PLACES, FORMS, save, get, list, row, submit, takeBack, notSending, addFile, removeFile, fileData, filesOf, filingsOf,
  holdState, releaseHeld, problems, fullNamesIn, fileIt, letterPdf, htmlOf, dispatch, fingerprintOf, isSafeguarding };
