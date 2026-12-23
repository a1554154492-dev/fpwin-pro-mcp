'use strict';
/**
 * lib/variablecsv.js - read/patch the variables CSV that FPWIN Pro 7 exports
 * (项目 > 导出 > 变量作为CSV文件). Format: UTF-16LE with BOM, semicolon separated,
 * header/prelude lines, then one record per variable:
 *
 *   ＜scope＞;＜name＞;＜IEC address＞;＜FP address＞;＜type＞;＜initial value＞;＜comment＞
 *
 * `patch()` edits records in place and can add new global variables, so a caller
 * can go from "export CSV" to "import CSV" without touching the IDE by hand.
 */
const fs = require('fs');

function decode(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { encoding: 'utf16le', text: buf.slice(2).toString('utf16le') };
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { encoding: 'utf8', text: buf.slice(3).toString('utf8') };
  return { encoding: 'utf8', text: buf.toString('utf8') };
}

function encode(text, encoding) {
  if (encoding === 'utf16le') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  return Buffer.from('\ufeff' + text, 'utf8');
}

/** Split one CSV line on ';' honouring double-quoted fields. */
function split(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else { quoted = !quoted; }
      continue;
    }
    if (ch === ';' && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function join(fields) {
  return fields.map((f) => {
    const s = String(f == null ? '' : f);
    return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(';');
}

const FIELDS = ['scope', 'name', 'addressIec', 'addressFp', 'type', 'initial', 'comment'];

function parseVarLine(line) {
  if (!/^VAR_[A-Z_]+;/.test(line)) return null;
  const f = split(line);
  if (f.length < 2) return null;
  const rec = {};
  FIELDS.forEach((k, i) => { rec[k] = f[i] === undefined ? '' : f[i]; });
  rec.extra = f.slice(FIELDS.length);
  return rec;
}

function formatVarLine(rec) {
  return join(FIELDS.map((k) => rec[k] === undefined ? '' : rec[k]).concat(rec.extra || []));
}

function read(file) {
  const buf = fs.readFileSync(file);
  const { encoding, text } = decode(buf);
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  return { file, encoding, eol, lines: text.replace(/\ufeff/g, '').split(/\r?\n/) };
}

function write(file, doc) {
  fs.writeFileSync(file, encode(doc.lines.join(doc.eol), doc.encoding));
  return { file, bytes: fs.statSync(file).size, encoding: doc.encoding };
}

function variables(doc) {
  const out = [];
  doc.lines.forEach((line, index) => {
    const rec = parseVarLine(line);
    if (rec) out.push({ ...rec, line: index });
  });
  return out;
}

/** CSV section that holds each variable scope. */
const SCOPE_SECTION = {
  VAR_GLOBAL: 'SECTION;GLOBAL_VARS',
  VAR_EXTERNAL: 'SECTION;GLOBAL_VARS',
};

function sectionRange(doc, name) {
  const start = doc.lines.findIndex((l) => l.trim() === name);
  if (start < 0) return null;
  let end = doc.lines.length;
  for (let i = start + 1; i < doc.lines.length; i++) {
    if (/^SECTION;/.test(doc.lines[i].trim())) { end = i; break; }
  }
  return { start, end };
}

/**
 * Where a new record goes. Two shapes come out of the IDE:
 *
 *   1. "变量表" export (项目 > 导出 > 变量作为CSV文件): a plain header line
 *      (`区段 1;区段 2;...`) followed by VAR_ records, no SECTION blocks.
 *   2. project-level export (the .asc-style dump): SECTION;COMMON / GLOBAL_VARS /
 *      TASK_POOL / POU_POOL / TYPE / PLC_CONFIG blocks. There the record must land
 *      inside SECTION;GLOBAL_VARS - anchoring at "SECTION;TYPE" (the first
 *      implementation) put it after POU_POOL and the IDE dropped it on import.
 */
function insertPosition(doc, scope) {
  const head = new RegExp('^' + scope + ';');
  const wanted = SCOPE_SECTION[scope] || 'SECTION;GLOBAL_VARS';
  const range = sectionRange(doc, wanted) || sectionRange(doc, 'SECTION;GLOBAL_VARS');
  if (range) {
    for (let i = range.end - 1; i > range.start; i--) {
      if (head.test(doc.lines[i].trim())) return i + 1;
    }
    const varNumber = doc.lines.findIndex((l, i) => i > range.start && i < range.end && /^VARNUMBER;/.test(l.trim()));
    return varNumber >= 0 ? varNumber + 1 : range.start + 1;
  }
  // Flat "变量表" format: append after the last record of the same scope so the
  // header line and any other scopes stay where they are.
  for (let i = doc.lines.length - 1; i >= 0; i--) {
    if (head.test(doc.lines[i].trim())) return i + 1;
  }
  const anyRecord = doc.lines.findIndex((l) => /^VAR_[A-Z_]+;/.test(l.trim()));
  return anyRecord >= 0 ? anyRecord : doc.lines.length;
}

/**
 * Apply patch operations to the variable records of a document.
 * ops:
 *   { op: 'set', name, field, value }
 *   { op: 'add', name, type, initial, comment, addressIec, addressFp, scope }
 *   { op: 'remove', name }
 * @returns {{doc:object, changes:Array}}
 */
function patch(doc, ops) {
  const changes = [];
  for (const op of ops || []) {
    const vars = variables(doc);
    const hit = vars.find((v) => v.name === op.name);
    if (op.op === 'set') {
      if (!hit) throw new Error('variable not found: ' + op.name);
      const field = op.field || 'initial';
      if (!FIELDS.includes(field)) throw new Error('unknown field: ' + field);
      const rec = { ...hit };
      rec[field] = op.value == null ? '' : String(op.value);
      doc.lines[hit.line] = formatVarLine(rec);
      changes.push({ op: 'set', name: op.name, field, from: hit[field], to: rec[field] });
    } else if (op.op === 'add') {
      if (hit) throw new Error('variable already exists: ' + op.name);
      const rec = {
        scope: op.scope || 'VAR_GLOBAL',
        name: op.name,
        addressIec: op.addressIec || '',
        addressFp: op.addressFp || '',
        type: op.type || 'BOOL',
        initial: op.initial == null ? 'FALSE' : String(op.initial),
        comment: op.comment || '',
      };
      const at = insertPosition(doc, rec.scope);
      doc.lines.splice(at, 0, formatVarLine(rec));
      changes.push({ op: 'add', name: op.name, record: rec, line: at });
    } else if (op.op === 'remove') {
      if (!hit) throw new Error('variable not found: ' + op.name);
      doc.lines.splice(hit.line, 1);
      changes.push({ op: 'remove', name: op.name });
    } else {
      throw new Error('unknown op: ' + op.op);
    }
  }
  return { doc, changes };
}

module.exports = { read, write, variables, patch, parseVarLine, formatVarLine, split, join, FIELDS, insertPosition, sectionRange };
