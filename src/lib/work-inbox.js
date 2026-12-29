
const BREAK_GLASS = ['safeguarding', 'building', 'child_unaccounted'];
const TIMEOUT_MS = 5000;

function isConfigured() {
  return Boolean(process.env.WORK_INBOX_URL && process.env.WORK_INBOX_SECRET);
}

/**
 * @param {object} item
 * @param {string} item.category  one of BREAK_GLASS
 * @param {string} item.title     short, no child names
 * @param {string} [item.body]    optional detail, no child names
 * @param {string} [item.kind]    note | reminder | task  (default task)
 * @returns {Promise<boolean>}    true if the inbox accepted it
 */
async function pushBreakGlass(item) {
  if (!isConfigured()) return false;
  if (!item || !BREAK_GLASS.includes(item.category)) return false;
  if (!item.title) return false;

  const payload = {
    kind: item.kind || 'task',
    title: String(item.title).slice(0, 200),
    category: item.category,
  };
  if (item.body) payload.body = String(item.body).slice(0, 4000);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(process.env.WORK_INBOX_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Inbox-Secret': process.env.WORK_INBOX_SECRET,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return res.status === 202;
  } catch (_e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { pushBreakGlass, isConfigured, BREAK_GLASS };
