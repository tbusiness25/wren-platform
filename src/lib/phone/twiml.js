'use strict';
/**
 * twiml.js — b552 (2026-11-04). TwiML document builders.
 *
 * Separate from the Twilio adapter because the SIMULATOR builds the same
 * documents. That is deliberate and it is the whole reason the simulator is
 * worth having: if the simulator produced its own JSON instructions, then
 * "it worked in the simulator" would say nothing about what Twilio will do.
 * Here the routing engine produces one plan, both providers render it with
 * these functions, and the simulator additionally drives the plan locally so a
 * browser can click answer / no-answer / voicemail.
 *
 * Reference: https://www.twilio.com/docs/voice/twiml
 */

/** XML-escape a text node or attribute value. Never interpolate raw. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function doc(inner) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>${inner}</Response>`;
}

function say(text, opts = {}) {
  const voice = opts.voice || 'Polly.Amy';   // UK English
  const lang = opts.language || 'en-GB';
  return `<Say voice="${esc(voice)}" language="${esc(lang)}">${esc(text)}</Say>`;
}

function pause(seconds) {
  return `<Pause length="${Number(seconds) || 1}"/>`;
}

function hangup() { return '<Hangup/>'; }

function redirect(url, method = 'POST') {
  return `<Redirect method="${esc(method)}">${esc(url)}</Redirect>`;
}

/**
 * A ring step: one <Dial> with every target as a child, so Twilio rings them
 * all at once and the first to answer wins (up to 10 <Client>s per Dial —
 * https://www.twilio.com/docs/voice/twiml/client).
 *
 * answerOnBridge="true" matters: without it Twilio answers the inbound call
 * immediately and the caller hears silence rather than ringing, and billing
 * starts early.
 *
 * @param {Array<{kind:'client'|'number'|'sip', value:string}>} targets
 * @param {{timeout:number, actionUrl:string, callerId?:string, record?:boolean,
 *          recordingStatusCallback?:string}} opts
 */
function dialStep(targets, opts) {
  const attrs = [
    `action="${esc(opts.actionUrl)}"`,
    'method="POST"',
    `timeout="${Math.max(5, Math.min(60, Number(opts.timeout) || 20))}"`,
    'answerOnBridge="true"',
  ];
  if (opts.callerId) attrs.push(`callerId="${esc(opts.callerId)}"`);
  if (opts.record) {
    attrs.push('record="record-from-answer-dual"');
    if (opts.recordingStatusCallback) {
      attrs.push(`recordingStatusCallback="${esc(opts.recordingStatusCallback)}"`);
      attrs.push('recordingStatusCallbackMethod="POST"');
    }
  }
  const kids = targets.map(t => {
    if (t.kind === 'client') return `<Client>${esc(t.value)}</Client>`;
    if (t.kind === 'sip')    return `<Sip>${esc(t.value)}</Sip>`;
    return `<Number>${esc(t.value)}</Number>`;
  }).join('');
  return `<Dial ${attrs.join(' ')}>${kids}</Dial>`;
}

/**
 * The message-taking step. maxLength is capped so a caller cannot leave a
 * forty-minute recording, and playBeep is on so they know when to start.
 */
function recordVoicemail(opts) {
  const a = [
    `action="${esc(opts.actionUrl)}"`,
    'method="POST"',
    `maxLength="${Math.max(10, Math.min(300, Number(opts.maxLength) || 120))}"`,
    'playBeep="true"',
    'trim="trim-silence"',
    'timeout="5"',
  ];
  if (opts.recordingStatusCallback) {
    a.push(`recordingStatusCallback="${esc(opts.recordingStatusCallback)}"`);
    a.push('recordingStatusCallbackMethod="POST"');
  }
  return `<Record ${a.join(' ')}/>`;
}

function staticFallback(managerMobile) {
  const inner = managerMobile
    ? say('Thank you for calling Your Nursery. Please hold while we connect you.')
      + `<Dial timeout="30" answerOnBridge="true"><Number>${esc(managerMobile)}</Number></Dial>`
      + say('Sorry, we could not connect you. Please call back shortly.')
    : say('Thank you for calling Your Nursery. Our phone system is temporarily '
        + 'unavailable. Please call back shortly, or email us.');
  return doc(inner);
}

module.exports = { esc, doc, say, pause, hangup, redirect, dialStep, recordVoicemail, staticFallback };
