'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULT_MAP = {
  base: 'https://clientportal.paycheck.co.uk/',
  login: { email: '#loginEmail', password: '#loginPassword input[type="password"], input#loginPassword[type="password"]', submit: '#loginButton',
    error: '.p-toast-message-error, .p-message-error, .alert-danger, .error-message, [role="alert"]' },
  twoFactor: { input: 'input[autocomplete="one-time-code"], input[formcontrolname*="otp" i], input[formcontrolname*="code" i], input[id*="otp" i], input[id*="verification" i], input[name*="otp" i]',
    submit: 'button:has-text("Verify"), button:has-text("Submit"), button:has-text("Continue"), button[type="submit"]' },
  // A visible challenge. The invisible reCAPTCHA badge and its hidden frames do not count.
  captcha: 'iframe[title*="challenge" i], iframe[src*="recaptcha/api2/bframe"], iframe[src*="challenges.cloudflare.com"], iframe[src*="hcaptcha.com"], .cf-turnstile, #cf-challenge-running',
  nav: [
    { name: 'Document Manager', text: 'Document Manager' },
    { name: 'My Documents', text: 'My Documents' },
    { name: 'Upload Document', text: 'Upload Document' },
  ],
  dialog: { root: '.p-dialog, [role="dialog"], .modal.show, .modal-dialog', type: { label: 'Type', value: 'Payroll File' }, frequency: { label: 'Frequency', value: 'Monthly' },
    taxPeriod: { label: 'Tax Period' }, file: 'input[type="file"]', submit: ['Upload', 'Save', 'Submit'],
    done: '.p-toast-message-success, .alert-success, .p-message-success' },
};
const STEP_MS = 20000;

function loadPlaywright() {
  const tries = [process.env.PLAYWRIGHT_PATH, 'playwright', '/app/qa-tester/node_modules/playwright'].filter(Boolean);
  for (const t of tries) { try { return require(t); } catch (_) {} }
  throw new Error('Playwright is not installed here (looked in ' + tries.join(', ') + ')');
}
function mergeMap(over) {
  let file = {};
  if (process.env.PAYCHECK_PORTAL_MAP) { try { file = JSON.parse(fs.readFileSync(process.env.PAYCHECK_PORTAL_MAP, 'utf8')); } catch (_) {} }
  const out = JSON.parse(JSON.stringify(DEFAULT_MAP));
  for (const src of [file, over || {}]) for (const [k, v] of Object.entries(src)) out[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...out[k], ...v } : v;
  return out;
}
/** The UK tax month a pay date falls in: month 1 is 6 April to 5 May. Payday 1 December is month 8. */
function taxPeriodFor(ymd) {
  const [, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
  return d >= 6 ? ((m - 4 + 12) % 12) + 1 : ((m - 5 + 12) % 12) + 1;
}

/** The first of these to come back with a value; null only when every one has given up. (Promise.race would take an early null.) */
function firstOf(promises) {
  return new Promise(resolve => {
    let left = promises.length;
    promises.forEach(p => Promise.resolve(p).then(v => { if (v != null) resolve(v); else if (--left === 0) resolve(null); }, () => { if (--left === 0) resolve(null); }));
  });
}
async function visible(page, selector, ms = 0) {
  try {
    const loc = page.locator(selector);
    if (ms) await loc.first().waitFor({ state: 'visible', timeout: ms });
    const n = await loc.count();
    for (let i = 0; i < n; i++) {
      const el = loc.nth(i);
      if (!(await el.isVisible())) continue;
      const box = await el.boundingBox();
      if (box && box.width > 40 && box.height > 40) return true;      // a 0-size or badge-only frame is not a challenge
    }
    return false;
  } catch (_) { return false; }
}
/** Something clickable carrying these words: a menu entry, a link, a button. Exact words first. */
function byWords(scope, text) {
  const re = new RegExp('^\\s*' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
  return scope.getByRole('menuitem', { name: re }).or(scope.getByRole('link', { name: re })).or(scope.getByRole('button', { name: re }))
    .or(scope.getByRole('tab', { name: re })).or(scope.getByText(re));
}
/** Set a labelled field in the dialog: a native <select>, or a PrimeNG dropdown (click it, click the option). */
async function choose(page, dialog, label, value) {
  const want = String(value);
  const exact = new RegExp('^\\s*' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
  const lab = dialog.getByText(new RegExp('^\\s*' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\*?\\s*:?\\s*$', 'i')).first();
  await lab.waitFor({ state: 'visible', timeout: STEP_MS });
  // The control is the first select / dropdown / combobox that follows the label in the page.
  const control = lab.locator('xpath=following::*[self::select or self::p-dropdown or self::p-select or @role="combobox" or contains(concat(" ",normalize-space(@class)," ")," p-dropdown ")][1]');
  await control.waitFor({ state: 'visible', timeout: STEP_MS });
  const tag = await control.evaluate(e => e.tagName.toLowerCase());
  if (tag === 'select') {
    const opts = await control.locator('option').allTextContents();
    const hit = opts.find(o => exact.test(o)) || opts.find(o => o.trim().toLowerCase().includes(want.toLowerCase()));
    if (!hit) throw new Error(`"${label}" has no choice "${want}"`);
    await control.selectOption({ label: hit });
    return;
  }
  await control.click();
  const option = page.getByRole('option', { name: exact }).or(page.locator('.p-dropdown-item, .p-select-option, li[role="option"]').filter({ hasText: exact })).first();
  try { await option.waitFor({ state: 'visible', timeout: 6000 }); }
  catch (_) { await page.keyboard.press('Escape').catch(() => {}); throw new Error(`"${label}" has no choice "${want}"`); }
  await option.click();
}

/**
 * opts: { mode: 'dry_run' | 'live', creds: { user, pass, totp }, file: { path, name } (live only), taxPeriod: 1..12,
 *         base, map, screenshotDir, headless (default true), log }
 * → { status: 'dialog_open' | 'uploaded' | 'stopped' | 'failed', stopped_at, reason, screenshot, login_attempts }
 */
async function run(opts = {}) {
  const mode = opts.mode === 'live' ? 'live' : 'dry_run';
  const map = mergeMap(opts.map);
  const base = opts.base || map.base;
  const log = opts.log || (() => {});
  const creds = opts.creds || {};
  const result = { mode, status: 'stopped', stopped_at: null, reason: null, screenshot: null, login_attempts: 0, steps: [] };
  const stop = (at, reason, status = 'stopped') => { result.status = status; result.stopped_at = at; result.reason = reason; return result; };
  if (!creds.user || !creds.pass) return stop('before_start', 'The Paycheck sign-in is not set. Add PAYCHECK_USER and PAYCHECK_PASS to editions/ladn/.env.');
  if (mode === 'live') {
    if (!opts.file || !opts.file.path || !fs.existsSync(opts.file.path)) return stop('before_start', 'There is no file to upload.');
    if (!(Number(opts.taxPeriod) >= 1 && Number(opts.taxPeriod) <= 12)) return stop('before_start', 'The tax period must be 1 to 12.');
  }
  const shotDir = opts.screenshotDir || path.join(require('os').tmpdir(), 'paycheck-upload');
  fs.mkdirSync(shotDir, { recursive: true, mode: 0o700 });

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: opts.headless !== false });
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: false })).newPage();
  const shot = async name => {
    try {
      // never a typed password in a picture
      await page.locator('input[type="password"]').evaluateAll(els => els.forEach(e => { e.value = ''; })).catch(() => {});
      const file = path.join(shotDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${mode}-${name}.png`);
      await page.screenshot({ path: file, fullPage: false });
      fs.chmodSync(file, 0o600);
      result.screenshot = file;
    } catch (_) {}
  };
  const step = name => { result.steps.push(name); log(`  ${name}`); };

  try {
    // 1. the login page
    step('open the login page');
    await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 45000 });
    try { await page.locator(map.login.email).first().waitFor({ state: 'visible', timeout: STEP_MS }); }
    catch (_) { await shot('no-login-form'); return stop('login_page', 'The login page did not show its email box. The portal may have changed or be down.'); }
    if (await visible(page, map.captcha)) { await shot('captcha'); return stop('captcha', 'The portal showed a CAPTCHA before sign-in. Wren does not answer those: sign in yourself.'); }

    // 2. sign in — ONCE
    step('sign in (one attempt)');
    await page.locator(map.login.email).filter({ visible: true }).first().fill(creds.user);
    await page.locator(map.login.password).filter({ visible: true }).first().fill(creds.pass);
    result.login_attempts = 1;
    await page.locator(map.login.submit).filter({ visible: true }).first().click();
    // "Signed in" = the login form has gone and nothing is asking for a code. Not a menu word: the landing page is unknown.
    const seen = (sel, what, state = 'visible') => page.locator(sel).filter(state === 'visible' ? { visible: true } : {}).first().waitFor({ state, timeout: 30000 }).then(() => what).catch(() => null);
    let outcome = await firstOf([
      seen(map.login.email, 'gone', 'hidden'),
      seen(map.twoFactor.input, 'code'),
      seen(map.login.error, 'error'),
      (async () => { for (let i = 0; i < 30; i++) { if (await visible(page, map.captcha)) return 'captcha'; await page.waitForTimeout(1000); } return null; })(),
    ]);
    if (outcome === 'gone') {
      const code = await page.locator(map.twoFactor.input).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false);
      outcome = code ? 'code' : 'in';
    }
    if (outcome === 'captcha' || (outcome !== 'in' && outcome !== 'code' && await visible(page, map.captcha))) { await shot('captcha'); return stop('captcha', 'The portal showed a CAPTCHA challenge at sign-in. Wren does not answer those and has not tried again: sign in yourself, then run the dry run another day.'); }
    if (outcome === 'error') { await shot('login-refused'); return stop('login', 'The portal refused the sign-in. Wren tried once and will not try again: check PAYCHECK_USER and PAYCHECK_PASS before another run, so the account is not locked.'); }
    if (outcome === 'code') {
      if (!creds.totp) { await shot('code-asked'); return stop('two_factor', 'The portal asked for a sign-in code and PAYCHECK_TOTP_SECRET is not set. Nothing further was tried.'); }
      step('enter the sign-in code (one attempt)');
      const code = require('otplib').authenticator.generate(String(creds.totp).replace(/\s+/g, ''));
      const input = page.locator(map.twoFactor.input).filter({ visible: true }).first();
      await input.fill(code);
      await page.locator(map.twoFactor.submit).filter({ visible: true }).first().click();
      const after = await firstOf([input.waitFor({ state: 'hidden', timeout: 30000 }).then(() => 'in').catch(() => null), seen(map.login.error, 'error')]);
      if (after !== 'in') { await shot('code-refused'); return stop('two_factor', 'The portal did not accept the sign-in code. Wren tried once and will not try again.'); }
    } else if (outcome !== 'in') { await shot('login-stuck'); return stop('login', 'The sign-in did not get past the login page in 30 seconds. Wren tried once and will not try again.'); }

    // 3. Document Manager → My Documents → Upload Document
    for (const n of map.nav) {
      step(`open ${n.name}`);
      const target = n.selector ? page.locator(n.selector).first() : byWords(page, n.text).first();
      try { await target.waitFor({ state: 'visible', timeout: STEP_MS }); await target.click(); }
      catch (_) { await shot('no-' + n.name.toLowerCase().replace(/\W+/g, '-')); return stop('nav:' + n.name, `Signed in, but could not find "${n.name}" on the screen. The screenshot shows what was there.`); }
    }
    const dialog = page.locator(map.dialog.root).filter({ has: page.locator(map.dialog.file) }).last();
    try { await dialog.waitFor({ state: 'visible', timeout: STEP_MS }); }
    catch (_) {
      // a file input is often hidden behind a "Choose" button: accept a dialog with one attached but not visible
      const any = page.locator(map.dialog.root).last();
      if (!(await any.isVisible().catch(() => false))) { await shot('no-dialog'); return stop('dialog', 'Pressed "Upload Document" but no upload box opened.'); }
    }
    const box = (await dialog.isVisible().catch(() => false)) ? dialog : page.locator(map.dialog.root).last();

    // 4. the three choices
    try {
      step('set Type to Payroll File'); await choose(page, box, map.dialog.type.label, map.dialog.type.value);
      step('set Frequency to Monthly'); await choose(page, box, map.dialog.frequency.label, map.dialog.frequency.value);
      if (opts.taxPeriod != null) { step(`set the tax period to ${Number(opts.taxPeriod)}`); await choose(page, box, map.dialog.taxPeriod.label, String(Number(opts.taxPeriod))); }
    } catch (e) { await shot('dialog-field'); return stop('dialog_fields', `The upload box is open, but a choice could not be set: ${String(e.message).split('\n')[0].slice(0, 160)}.`); }

    if (mode === 'dry_run') {
      await shot('upload-dialog');
      step('dry run: stopped at the open upload box, nothing attached, Upload not pressed');
      result.status = 'dialog_open'; result.stopped_at = 'dialog'; result.reason = 'Dry run: signed in and opened the upload box with the choices set. Nothing was attached or sent.';
      return result;
    }

    // 5. live: attach and press Upload — once
    step('attach the file');
    await box.locator(map.dialog.file).first().setInputFiles({ name: opts.file.name || path.basename(opts.file.path), mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: fs.readFileSync(opts.file.path) });
    await shot('before-upload');
    step('press Upload (once)');
    let pressed = false;
    for (const word of map.dialog.submit) {
      const btn = box.getByRole('button', { name: new RegExp('^\\s*' + word + '\\s*$', 'i') }).first();
      if (await btn.isVisible().catch(() => false)) { await btn.click(); pressed = true; break; }
    }
    if (!pressed) { await shot('no-upload-button'); return stop('upload_button', 'The file is attached but no Upload button was found. Nothing was sent.'); }
    const done = await firstOf([
      page.locator(map.dialog.done).first().waitFor({ state: 'visible', timeout: 45000 }).then(() => 'toast').catch(() => null),
      box.waitFor({ state: 'hidden', timeout: 45000 }).then(() => 'closed').catch(() => null),
    ]);
    await shot('after-upload');
    if (!done) return stop('confirm', 'Upload was pressed once but the portal did not confirm it. CHECK My Documents by hand before doing anything else: it may have gone.', 'failed');
    result.status = 'uploaded'; result.stopped_at = null; result.reason = 'The portal confirmed the upload.';
    return result;
  } catch (e) {
    await shot('error');
    return stop(result.steps[result.steps.length - 1] || 'unknown', 'The browser stopped: ' + String(e.message).split('\n')[0].slice(0, 200), 'failed');
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { run, taxPeriodFor, DEFAULT_MAP, mergeMap };
