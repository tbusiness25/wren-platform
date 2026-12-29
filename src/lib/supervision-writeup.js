'use strict';
const ai = require('./ai-models');

/** Split a chunk's text into readable lines (1–2 sentences, ~60–260 chars). */
function toLines(chunkTexts) {
  const out = [];
  for (const { idx, text } of chunkTexts) {
    const sentences = String(text || '').replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+["')]*|[^.!?]+$/g) || [];
    let buf = '';
    const flush = () => { if (buf.trim()) out.push({ chunk: idx, text: buf.trim() }); buf = ''; };
    for (const s of sentences) {
      buf = buf ? buf + ' ' + s.trim() : s.trim();
      if (buf.length >= 60) flush();
    }
    flush();
  }
  // a stray very short tail joins the previous line of the same chunk
  const merged = [];
  for (const l of out) {
    const p = merged[merged.length - 1];
    if (p && p.chunk === l.chunk && l.text.length < 25) p.text += ' ' + l.text; else merged.push({ ...l });
  }
  return merged.map((l, i) => ({ i, chunk: l.chunk, text: l.text, speaker: null }));
}

// Whisper "base" invents these on near-silence. A chunk that is ONLY one of them is dropped.
const HALLUCINATIONS = /^(thank you\.?|thanks for watching\.?|thanks\.?|you|bye\.?|\.+|okay\.?)$/i;
function isHallucination(text) { return HALLUCINATIONS.test(String(text || '').trim()); }

function todayISO() { return new Date().toISOString().slice(0, 10); }

function buildPrompt(lines, ctx) {
  const numbered = lines.map(l => `[${l.i}] ${l.text}`).join('\n');
  return `You write up UK nursery staff supervision meetings. A 1:1 supervision between the SUPERVISOR (${ctx.supervisorFirst}) and ${ctx.staffFirst} was recorded and transcribed. The transcript has NO speaker labels and may contain small transcription errors. Today is ${ctx.today} (${ctx.weekday}).

Work out who is speaking on each numbered line from the content: the supervisor asks about wellbeing, workload, key children, safeguarding, training, and sets actions; ${ctx.staffFirst} answers about their own work, feelings and children. Lines that continue the same thought stay with the same speaker.

Transcript:
${numbered}

Return ONLY valid JSON, no commentary, with exactly these keys:
{
 "speakers": [{"i": 0, "s": "supervisor|staff"}],   // one entry for EVERY line number 0..${lines.length - 1}
 "summary": "3-5 plain sentences of what the meeting covered",
 "wellbeing": {"text": "how ${ctx.staffFirst} is, in their circumstances", "rag": "green|amber|red", "reason": "why that rating"},
 "going_well": ["..."],
 "concerns": ["issues or worries raised by either person"],
 "training_needs": ["training / CPD wanted or needed"],
 "safeguarding": {"asked": true|false, "answer": "what was said, or 'Not discussed'", "flag": true|false},
 "actions": [{"who": "supervisor|staff", "text": "what will be done", "due": "YYYY-MM-DD or null"}],
 "next_supervision_date": "YYYY-MM-DD or null"
}
Rules: use only what is in the transcript — never invent. "rag": green = fine, amber = some strain, red = struggling or needs support; use green if wellbeing was not discussed. "flag": true ONLY if a safeguarding or child-protection concern or disclosure was raised. Resolve relative dates ("by Friday", "in four weeks") against today's date. Empty arrays where nothing was said. British English.`;
}

function extractJson(raw) {
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { /* fall through */ }
  try { return JSON.parse(m[0].replace(/\/\/[^\n"]*\n/g, '\n').replace(/,\s*([}\]])/g, '$1')); } catch { return null; }
}

const s = v => (typeof v === 'string' ? v.trim() : '');
const arr = v => (Array.isArray(v) ? v.map(x => (typeof x === 'string' ? x.trim() : '')).filter(Boolean) : []);
const isoDate = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? v.trim() : null);

/** Coerce whatever the model returned into the shape the review screen and Save expect. */
function normalise(j, lines) {
  const wb = j.wellbeing && typeof j.wellbeing === 'object' ? j.wellbeing : {};
  const sg = j.safeguarding && typeof j.safeguarding === 'object' ? j.safeguarding : {};
  const rag = String(wb.rag || 'green').toLowerCase();
  return {
    speakers: Array.isArray(j.speakers) ? j.speakers : [],
    writeup: {
      summary: s(j.summary),
      wellbeing: { text: s(wb.text), rag: ['green', 'amber', 'red'].includes(rag) ? rag : 'green', reason: s(wb.reason) },
      going_well: arr(j.going_well),
      concerns: arr(j.concerns),
      training_needs: arr(j.training_needs),
      safeguarding: { asked: sg.asked === true, answer: s(sg.answer) || 'Not discussed', flag: sg.flag === true },
      actions: (Array.isArray(j.actions) ? j.actions : [])
        .map(a => ({ who: a && a.who === 'staff' ? 'staff' : 'supervisor', text: s(a && a.text), due: isoDate(a && a.due) }))
        .filter(a => a.text),
      next_supervision_date: isoDate(j.next_supervision_date),
    },
    lineCount: lines.length,
  };
}

/** Run the local model. Throws on failure so the caller can record the reason. */
async function writeUp(lines, ctx) {
  if (!lines.length) throw new Error('There is no speech in this recording to write up.');
  const full = { today: todayISO(), weekday: new Date().toLocaleDateString('en-GB', { weekday: 'long' }), ...ctx };
  const resp = await fetch(`${ai.host()}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // think:false and no format:'json' — a thinking model returns an empty response when JSON-constrained
    // (see supervisions.js generateTargetedSummary).
    body: JSON.stringify({ model: ai.model('heavy'), prompt: buildPrompt(lines, full), stream: false, think: false, options: ai.options({ temperature: 0.2 }, 'long') }),
    signal: AbortSignal.timeout(300000),
  });
  if (!resp.ok) throw new Error(`The local model answered HTTP ${resp.status}`);
  const data = await resp.json();
  const j = extractJson(data.response);
  if (!j) throw new Error('The local model did not return a usable write-up');
  return normalise(j, lines);
}

/** Apply the model's speaker map to lines. Unlabelled lines inherit the previous speaker (first: supervisor). */
function applySpeakers(lines, speakers) {
  const map = new Map();
  for (const x of speakers || []) if (x && Number.isInteger(x.i) && (x.s === 'supervisor' || x.s === 'staff')) map.set(x.i, x.s);
  let prev = 'supervisor';
  return lines.map(l => {
    const sp = map.get(l.i) || prev; prev = sp;
    return { ...l, speaker: sp };
  });
}

/** Plain-text transcript with names, for ladn.supervisions.transcript. */
function labelledTranscript(lines, supervisorName, staffName) {
  const out = [];
  let last = null;
  for (const l of lines) {
    const who = l.speaker === 'staff' ? staffName : supervisorName;
    if (who !== last) { out.push(`${out.length ? '\n' : ''}${who}: ${l.text}`); last = who; } else out[out.length - 1] += ' ' + l.text;
  }
  return out.join('\n');
}

module.exports = { toLines, isHallucination, writeUp, applySpeakers, labelledTranscript, buildPrompt, normalise, extractJson };
