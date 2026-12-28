'use strict';

/*
 * Minimal Turing Shield X-Device-Token worker.
 *
 * stdout: one line of JSON, {"ok":true,"token":"...","ms":N} on success,
 * {"ok":false,"reason":"...","message":"..."} on failure. The token is
 * returned on stdout for the parent process only; nothing is written to
 * disk here and errors are redacted before printing.
 *
 * Environment:
 *   TURING_SDK_DIR            domestic turing-sdk directory (required)
 *   TURING_CHANNEL_ID         109144
 *   TURING_PRODUCT_NAME       WorkBuddy
 *   TURING_PRODUCT_VERSION    5.13.2 (default, or WORKBUDDY_APP_VERSION)
 *   TURING_KEYCHAIN_STORAGE   false (always forced off here)
 *   TURING_TIMEOUT_MS         10000 (plus a 3000ms watchdog)
 */

const fs = require('node:fs');
const path = require('node:path');

const sdkDir = String(process.env.TURING_SDK_DIR || '').trim();
const timeoutMs = Number.parseInt(process.env.TURING_TIMEOUT_MS || '10000', 10) || 10000;
let finished = false;

function sanitize(value) {
  return String(value == null ? '' : value)
    .replace(/v3:[A-Za-z0-9+/=._~:-]{8,}/g, 'v3:<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1<redacted>')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
}

function finish(code, payload) {
  if (finished) return;
  finished = true;
  clearTimeout(watchdog);
  process.stdout.write(JSON.stringify(payload) + '\n', () => process.exit(code));
}

const watchdog = setTimeout(() => {
  finish(3, { ok: false, reason: 'timeout', message: sanitize(`no answer within ${timeoutMs + 3000}ms`) });
}, timeoutMs + 3000);

function main() {
  if (!sdkDir) {
    finish(1, { ok: false, reason: 'no-sdk-dir', message: 'TURING_SDK_DIR is not set' });
    return;
  }
  let sdk;
  try {
    sdk = require(sdkDir);
  } catch (error) {
    finish(1, { ok: false, reason: 'load-failed', message: sanitize(error && error.message || error) });
    return;
  }

  const supported = typeof sdk.isSupported === 'function' && sdk.isSupported() === true;
  if (!supported) {
    let loadError = typeof sdk.getLoadError === 'function' ? sdk.getLoadError() : null;
    finish(1, {
      ok: false,
      reason: 'unsupported',
      message: sanitize(loadError || `unsupported platform ${process.platform}`),
    });
    return;
  }

  let variant = '';
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json'), 'utf8'));
    variant = typeof parsed.variant === 'string' ? parsed.variant : '';
  } catch { /* checked by the parent too */ }
  if (variant !== 'domestic') {
    finish(1, { ok: false, reason: 'not-domestic', message: `sdk variant is ${sanitize(variant || 'unknown')}` });
    return;
  }

  const channelId = Number.parseInt(process.env.TURING_CHANNEL_ID || '109144', 10);
  const productName = process.env.TURING_PRODUCT_NAME || 'WorkBuddy';
  const productVersion = process.env.TURING_PRODUCT_VERSION || process.env.WORKBUDDY_APP_VERSION || '5.13.2';

  const startedAt = Date.now();
  Promise.resolve()
    .then(() => {
      // keychain storage is always off: the token stays in memory only
      sdk.configure(channelId, productName, productVersion, false);
      return sdk.fetchDeviceToken({
        usingCachedMessage: true,
        includesOutdatedMessage: true,
        includesDeviceInfo: true,
        timeoutMs,
      });
    })
    .then((value) => {
      const token = typeof value === 'string' ? value.trim() : '';
      if (!token) {
        finish(2, { ok: false, reason: 'empty', message: 'sdk returned an empty token', ms: Date.now() - startedAt });
        return;
      }
      finish(0, { ok: true, token, ms: Date.now() - startedAt });
    })
    .catch((error) => {
      finish(2, {
        ok: false,
        reason: 'fetch-failed',
        message: sanitize(error && error.message || error),
        ms: Date.now() - startedAt,
      });
    });
}

main();
