'use strict';
function isLocalOnly() {
  const v = String(process.env.WREN_LOCAL_ONLY || '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  const provider = String(process.env.AI_PROVIDER || '').trim().toLowerCase() || 'ollama';
  return provider === 'ollama' || provider === 'local';
}

module.exports = { isLocalOnly };
