'use strict';
const { execSync } = require('child_process');
const fs = require('fs');

let cached = null;

function buildInfo() {
  if (cached) return cached;
  let commit = process.env.WREN_BUILD_COMMIT || '';
  let builtAt = process.env.WREN_BUILD_AT || '';
  if (!commit) {
    try { commit = execSync('git rev-parse --short HEAD', { cwd: '/app', stdio: ['ignore','pipe','ignore'] }).toString().trim(); }
    catch (_) { commit = ''; }
  }
  if (!builtAt) {
    // the image build stamps this file; fall back to when the app's entrypoint was written
    for (const f of ['/app/BUILD_AT', '/app/package.json']) {
      try { builtAt = fs.statSync(f).mtime.toISOString(); break; } catch (_) { /* next */ }
    }
  }
  const short = (builtAt || '').slice(0, 16).replace('T', ' ');
  cached = {
    build: short ? short.replace(/[-: ]/g, '').slice(0, 12) : 'unknown',   // e.g. 202609241100
    commit: commit || 'unknown',
    built_at: builtAt || null,
    node: process.version,
  };
  return cached;
}

module.exports = { buildInfo };
