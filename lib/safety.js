'use strict';
/**
 * Small safety helpers shared by server.js and the tests:
 *   - sha256 / canonical JSON (used by the write confirmation token)
 *   - local-path validation (no UNC, ADS or reserved device names)
 *   - "is this path inside that directory" checks
 *
 * No third-party dependencies.
 */
const crypto = require('crypto');
const path = require('path');

/** sha256 hex of a Buffer, string (utf8) or Uint8Array. */
function sha256(data) {
  if (typeof data === 'string') data = Buffer.from(data, 'utf8');
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Stable JSON for hashing: object keys sorted recursively, undefined values dropped. */
function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

/** True when `child` is the same as, or below, `parent` (case-insensitive on Windows). */
function isWithin(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !rel.startsWith('../');
}

/**
 * Reject paths that are not plain local drive/relative paths:
 * UNC/network shares, alternate data streams (`file:stream`), NUL bytes and
 * Windows reserved device names. Returns the original string; callers resolve it.
 */
function assertPlainLocalPath(raw, label = 'path') {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${label} must be a non-empty string`);
  if (raw.includes('\0')) throw new Error(`${label} contains a NUL byte`);
  if (/^(\\\\|\/\/)/.test(raw)) {
    throw new Error(`${label} must be a local path, not a UNC/network path: ${raw}`);
  }
  if (/^[A-Za-z]:(?![\\/])/.test(raw)) {
    throw new Error(`${label} is a drive-relative path (use a full drive path): ${raw}`);
  }
  const win = path.win32.parse(raw);
  const rest = raw.slice(win.root.length);
  if (rest.includes(':')) {
    throw new Error(`${label} contains an alternate data stream (':'): ${raw}`);
  }
  for (const seg of rest.split(/[\\/]+/).filter(Boolean)) {
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(seg)) {
      throw new Error(`${label} uses a reserved Windows device name: ${seg}`);
    }
  }
  return raw;
}

module.exports = { sha256, canonicalJson, isWithin, assertPlainLocalPath };
