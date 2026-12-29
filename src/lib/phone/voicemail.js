'use strict';
/**
 * voicemail.js — b552 (2026-11-04). A message somebody left, transcribed here.
 *
 * TRANSCRIPTION IS LOCAL, ALWAYS. The wren-whisper container on wren-server,
 * never a cloud STT. A voicemail from a nursery number is a parent saying their
 * child's name, that they are running late, sometimes something medical. That
 * is exactly the data the GDPR walls exist for, and the locked AI split (local
 * Ollama for LADN production) says the same thing about audio. There is no
 * cloud fallback in this file on purpose: if whisper is down the transcript
 * state is 'failed' and the manager plays the recording, which is a worse day
 * but not a leak.
 *
 * The audio itself: on Twilio the recording lives on Twilio and Wren keeps the
 * RecordingSid plus the URL, fetched with the account credentials when a human
 * plays it. We do not copy it into Wren's uploads tree in this build — that is
 * a retention decision with a DPIA attached, and it is in the go-live checklist
 * rather than quietly made here.
 */

const { getPool } = require('../../db/pool');
const store = require('./store');

const WHISPER_URL = process.env.WHISPER_URL || 'http://wren-whisper:9876';

/**
 * A valid 16-bit mono WAV of near-silence, for the simulator. Whisper returns
 * empty text for it, which is recorded honestly as an empty transcript rather
 * than a fabricated one — the point of the simulator run is to prove the PATH
 * works (store → whisper → notify), not to invent words.
 *
 * A faint 1 kHz tone at low amplitude rather than true digital silence, because
 * some decoders treat an all-zero file as corrupt.
 */
function syntheticWav(seconds = 5, sampleRate = 16000) {
  const n = Math.max(1, Math.floor(seconds * sampleRate));
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 1000 * i) / sampleRate) * 200);
    data.writeInt16LE(v, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);            // PCM
  header.writeUInt16LE(1, 22);            // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * File a voicemail and start the local transcription. Returns as soon as the row
 * exists — transcription continues in the background, so a carrier webhook is
 * never held open waiting for whisper.
 *
 * @param {object} o {call_id, provider, recording_sid, recording_url, from_number,
 *                    group_id, duration_s, audio?: Buffer}
 */
async function store_(o) {
  const db = getPool();
  const { rows } = await db.query(`
    INSERT INTO phone_voicemails
      (call_id, provider, recording_sid, recording_url, from_number, group_id,
       duration_s, transcript_state)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')
    RETURNING *
  `, [o.call_id || null, o.provider || 'simulator', o.recording_sid || null,
      o.recording_url || null, o.from_number || null, o.group_id || null,
      o.duration_s == null ? null : Number(o.duration_s)]);
  const row = rows[0];

  // Fire and forget. Never let transcription failure fail the voicemail.
  transcribe(row.id, o.audio || null)
    .catch(e => console.error('[phone-voicemail] transcribe failed:', e.message));
  notifyOffice(row)
    .catch(e => console.error('[phone-voicemail] notify failed:', e.message));

  return row;
}

/**
 * Transcribe one voicemail with wren-whisper. `audio` is a Buffer when the
 * caller already has the bytes (the simulator); otherwise the recording is
 * fetched from the provider with the stored credentials.
 */
async function transcribe(voicemailId, audio) {
  const db = getPool();
  const { rows } = await db.query(
    `SELECT * FROM phone_voicemails WHERE id=$1`, [voicemailId]);
  const vm = rows[0];
  if (!vm) return;

  let buf = audio;
  if (!buf && vm.recording_url) {
    buf = await fetchRecording(vm);
  }
  if (!buf) {
    await db.query(
      `UPDATE phone_voicemails SET transcript_state='skipped' WHERE id=$1`, [voicemailId]);
    return;
  }

  try {
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'audio/wav' }), 'voicemail.wav');
    const r = await fetch(`${WHISPER_URL}/transcribe`, {
      method: 'POST', body: fd, signal: AbortSignal.timeout(120000),
    });
    if (!r.ok) throw new Error(`whisper http ${r.status}`);
    const d = await r.json();
    const text = String((d && d.text) || '').trim();
    await db.query(`
      UPDATE phone_voicemails
         SET transcript=$2, transcript_state='done'
       WHERE id=$1`, [voicemailId, text || null]);
    return text;
  } catch (e) {
    await db.query(
      `UPDATE phone_voicemails SET transcript_state='failed' WHERE id=$1`, [voicemailId]);
    throw e;
  }
}

/**
 * Fetch the audio from the provider. Twilio serves a recording at
 * <url>.wav with the account credentials; the simulator has no URL.
 */
async function fetchRecording(vm) {
  if (vm.provider !== 'twilio' || !vm.recording_url) return null;
  const creds = await store.getCredentials('twilio');
  if (!creds.api_key_sid || !creds.api_key_secret) return null;
  const url = /\.(wav|mp3)$/i.test(vm.recording_url) ? vm.recording_url : vm.recording_url + '.wav';
  const auth = Buffer.from(`${creds.api_key_sid}:${creds.api_key_secret}`).toString('base64');
  const r = await fetch(url, {
    headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`recording fetch http ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

/**
 * Tell the office. Recipients come from phone_config.voicemail_recipients (a
 * list of staff ids); with none set it goes to whoever holds phone.manage,
 * resolved through the capability matrix rather than a second hard-coded list
 * of managers.
 *
 * The notification body carries the CALLER'S NUMBER and nothing else — not the
 * transcript. A voicemail transcript can name a child and can say something
 * safeguarding-shaped, and a push notification is read on a lock screen in
 * public. The transcript is on the Phone page, behind the capability.
 */
async function notifyOffice(vm) {
  const db = getPool();
  let recipients = [];
  try {
    const cfg = await store.getConfigValue('voicemail_recipients', []);
    if (Array.isArray(cfg) && cfg.length) recipients = cfg.map(Number).filter(Boolean);
  } catch (_) { /* fall through to the capability lookup */ }

  if (!recipients.length) {
    const { rows } = await db.query(`
      SELECT DISTINCT s.id
        FROM staff s
        LEFT JOIN staff_capabilities sc ON sc.staff_id = s.id
        LEFT JOIN capabilities c1 ON c1.id = sc.capability_id AND c1.key='phone.manage'
        LEFT JOIN roles r ON r.key = CASE s.role
                                            WHEN 'admin' THEN 'manager'
                                            WHEN 'owner' THEN 'manager'
                                            WHEN 'manager' THEN 'deputy'
                                            WHEN 'deputy_manager' THEN 'deputy'
                                            WHEN 'room_leader' THEN 'room-leader'
                                            ELSE s.role END
        LEFT JOIN role_capabilities rc ON rc.role_id = r.id
        LEFT JOIN capabilities c2 ON c2.id = rc.capability_id AND c2.key='phone.manage'
       WHERE s.is_active
         AND (c1.id IS NOT NULL OR c2.id IS NOT NULL OR s.id = 1)
    `);
    recipients = rows.map(r => r.id);
  }

  // b573c should-fix: an app-call voicemail's from_number is a rich caller
  // label built for the STAFF Phone page ("Jane Smith — Aisha's mother ·
  // Baby Room" — see src/routes/parents.js's _callerLabel()), not a bare
  // phone number. Using it here would put a parent's name, their child's
  // name and their room on a lock-screen notification — exactly what this
  // function's own header says never to do. The rich label still shows on
  // the Phone page itself (vm.from_number, unchanged), behind the
  // capability; the push just says a generic source, same restraint as a
  // withheld PSTN number gets.
  const from = vm.provider === 'app' ? 'someone using the Wren app' : (vm.from_number || 'a withheld number');
  const dur = vm.duration_s ? `${vm.duration_s}s` : '';
  const dispatcher = require('../../services/notification-dispatcher');
  for (const sid of recipients) {
    dispatcher.notify('phone_voicemail', 'staff', sid,
      'New voicemail on the nursery phone',
      `${from} left a message${dur ? ` (${dur})` : ''}. Open Phone to listen or read it.`,
      { link: '/phone.html#voicemail' });
  }
  return recipients.length;
}

/** Mark heard. Never deletes the audio — retention is a separate policy. */
async function markHeard(id, staffId) {
  const { rows } = await getPool().query(`
    UPDATE phone_voicemails SET heard_at=COALESCE(heard_at, now()), heard_by=COALESCE(heard_by,$2)
     WHERE id=$1 AND deleted_at IS NULL RETURNING *`, [id, staffId || null]);
  return rows[0] || null;
}

async function list(opts = {}) {
  const { rows } = await getPool().query(`
    SELECT v.*, g.name AS group_name,
           s.first_name || ' ' || s.last_name AS heard_by_name
      FROM phone_voicemails v
      LEFT JOIN phone_ring_groups g ON g.id = v.group_id
      LEFT JOIN staff s ON s.id = v.heard_by
     WHERE v.deleted_at IS NULL
       AND ($1::boolean IS NOT TRUE OR v.heard_at IS NULL)
     ORDER BY v.created_at DESC
     LIMIT $2
  `, [Boolean(opts.unheardOnly), Math.min(200, Number(opts.limit) || 50)]);
  return rows;
}

module.exports = {
  syntheticWav, store: store_, transcribe, fetchRecording, notifyOffice,
  markHeard, list, WHISPER_URL,
};
