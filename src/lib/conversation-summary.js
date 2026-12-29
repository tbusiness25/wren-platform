'use strict';
/**
 * conversation-summary.js — b593 (2026-11-16)
 *
 * The local-model core that src/lib/child-conversation.js's summary()/ask()
 * (b585) already used, lifted out so src/lib/parent-conversation.js can call
 * the IDENTICAL sovereign-model path for a parent's merged timeline instead
 * of a second, slightly-different copy of it. Every cache-table read/write
 * stays in the caller (each has its own table, keyed differently) — this
 * module only ever turns a list of timeline items into a summary or an
 * answer, through src/lib/sovereign-model.js, never anything else.
 */

const sovereign = require('./sovereign-model');

function dateOnly(ts) { return ts ? String(ts).slice(0, 10) : null; }

function promptLines(items) {
  return items.map((it, i) => {
    const who = it.type === 'message' ? it.from
      : it.type === 'call' ? `Call from ${it.from}`
      : (it.from + (it.to ? ' -> ' + it.to : ''));
    const tag = it.type === 'message' ? (it.eylog ? 'EyLog message' : 'Wren message')
      : it.type === 'call' ? 'Phone call'
      : `Email (${it.mailbox || 'mailbox not recorded'})`;
    return `${i + 1}. ${dateOnly(it.ts)} — ${tag} — ${who}${it.subject ? ' — ' + it.subject : ''}\n   ${String(it.body || '').replace(/\s+/g, ' ').slice(0, 300)}`;
  }).join('\n');
}

/**
 * Summarise a merged timeline. Never calls anything but the local model —
 * on any failure (unreachable Ascent, model error, nothing produced) returns
 * `unavailable` with a human sentence and `text: null`; it never falls back
 * to a cloud provider.
 *
 * @param {object[]} items  merged timeline, oldest first
 * @param {string} subjectLabel  e.g. "this family" / "this parent" — fills the prompt
 */
async function summariseTimeline(items, subjectLabel) {
  if (!items.length) {
    return { text: null, unavailable: 'No messages, emails or calls yet.', model: null, host: null, durationMs: 0 };
  }
  const prompt = `Summarise ${subjectLabel}'s whole conversation history with Your Nursery — Wren messages, emails and calls together, oldest first. Say who they are to the nursery, the history, any open questions, and anything still waiting on a reply FROM THE NURSERY, or that should be handled with care. Do not invent anything that is not below.

${promptLines(items.filter(i => !i.safeguarding))}

Reply with a single JSON object: {"summary":"...","open_questions":"the open questions, or null","waiting_on_us":"what we still owe a reply on, or null"}`;

  const started = Date.now();
  let text = null, unavailable = null, model = null, host = null;
  try {
    const probe = await sovereign.assertSovereign();
    model = probe.model; host = probe.host;
    const out = await sovereign.generateJSON({ prompt, temperature: 0.2, numPredict: 700, long: true });
    if (out.ok) {
      const v = out.value || {};
      const parts = [String(v.summary || '').trim()];
      if (v.open_questions && String(v.open_questions).toLowerCase() !== 'null') {
        parts.push('Open questions: ' + String(v.open_questions).trim());
      }
      if (v.waiting_on_us && String(v.waiting_on_us).toLowerCase() !== 'null') {
        parts.push('Waiting on us: ' + String(v.waiting_on_us).trim());
      }
      text = parts.filter(Boolean).join('\n\n').slice(0, 4000) || null;
      if (!text) unavailable = 'The local model produced no summary.';
    } else {
      unavailable = `The local model could not summarise this (${out.error}).`;
    }
  } catch (e) {
    unavailable = /unreachable/.test(e.message)
      ? 'Summaries are unavailable — the Ascent is not reachable. Family data is never sent to a cloud model, so there is nothing to fall back to.'
      : `Summaries are unavailable — ${e.message}`;
  }
  return { text, unavailable, model, host, durationMs: Date.now() - started };
}

/** Answer a question from a merged timeline only — nothing stored here. */
async function answerFromTimeline(items, question) {
  if (!items.length) {
    return { answer: "There is nothing in this conversation yet.", cited_dates: [], found: false, unavailable: null };
  }
  const prompt = `You answer questions about ONE conversation history with Your Nursery, from the Wren messages, emails and calls listed below (oldest first). Answer ONLY from what is listed. If the answer is not in it, say so plainly rather than guessing.

${promptLines(items.filter(i => !i.safeguarding))}

Question: ${String(question).slice(0, 500)}

Reply with a single JSON object: {"answer":"...","cited_dates":["YYYY-MM-DD", ...],"found":true}`;

  try {
    const probe = await sovereign.assertSovereign();
    const { model, host } = probe;
    const out = await sovereign.generateJSON({ prompt, temperature: 0.1, numPredict: 500, long: true });
    if (out.ok) {
      const v = out.value || {};
      return {
        answer: String(v.answer || '').trim().slice(0, 2000) || 'Wren could not answer that from this conversation.',
        cited_dates: Array.isArray(v.cited_dates) ? v.cited_dates.filter(Boolean).slice(0, 20) : [],
        found: v.found !== false,
        model, host,
      };
    }
    return { answer: null, cited_dates: [], found: false, unavailable: `The local model could not answer this (${out.error}).` };
  } catch (e) {
    return {
      answer: null, cited_dates: [], found: false,
      unavailable: /unreachable/.test(e.message)
        ? 'Asking is unavailable — the Ascent is not reachable. Family data is never sent to a cloud model.'
        : `Asking is unavailable — ${e.message}`,
    };
  }
}

module.exports = { summariseTimeline, answerFromTimeline, promptLines };
