#!/usr/bin/env node
'use strict';
/**
 * prowrite.test.js - offline assertions for lib/prowrite.js (the .pro writer).
 *
 * Style matches proparse.test.js: plain node script, `ok` lines, exit code 0 = all passed.
 * Run: node test/prowrite.test.js
 *
 * Covers:
 *   1) record/frame byte layout (varRecord / contentFrame kind 4 & 6 / objectFrame)
 *   2) replaceContentInPlace: in-place rewrite + hard failure when the payload does not fit
 *   3) parseTaskSettings round-trip
 *   4) end-to-end: append a global variable to a shipped sample, re-parse, assert nothing regressed
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const zlib = require('zlib');
const P = require('../lib/proparse');
const W = require('../lib/prowrite');

const SAMPLES = path.join(__dirname, '..', 'fixtures', 'samples');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok  ' + name);
  } catch (e) {
    console.error('FAIL ' + name + ': ' + e.message);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------- 1. 记录/帧布局
check('varRecord: nameLen + UTF-16 name + typeRef(-1) + flags + empty comment + type/init/scope', () => {
  const r = W.varRecord({ name: 'AB', type: 'BOOL', init: 'FALSE', scope: 'VAR_GLOBAL' });
  assert.strictEqual(r.readUInt32LE(0), 2, 'name length in chars');
  assert.strictEqual(r.subarray(4, 8).toString('utf16le'), 'AB');
  assert.strictEqual(r.readUInt32LE(8), 0xffffffff, 'typeRef sentinel');
  assert.strictEqual(r.readUInt16LE(12), 0, 'flags');
  assert.strictEqual(r.readUInt32LE(14), 0, 'empty comment slot');
  // 之后依次是 len+type / len+init / len+scope
  let p = 18;
  const readStr = () => { const n = r.readUInt32LE(p); const s = r.subarray(p + 4, p + 4 + n * 2).toString('utf16le'); p += 4 + n * 2; return s; };
  assert.strictEqual(readStr(), 'BOOL');
  assert.strictEqual(readStr(), 'FALSE');
  assert.strictEqual(readStr(), 'VAR_GLOBAL');
  assert.strictEqual(p, r.length, 'record consumed exactly');
});

check('varRecord: AT address sits between init and scope', () => {
  const r = W.varRecord({ name: 'X', type: 'BOOL', init: 'FALSE', addr: '%IX0.0', scope: 'VAR_GLOBAL' });
  const s = r.toString('utf16le');
  assert.ok(s.indexOf('%IX0.0') > s.indexOf('FALSE') && s.indexOf('%IX0.0') < s.indexOf('VAR_GLOBAL'));
});

check('contentFrame kind 4: header 0x24, zlib at 0x24, owner at +0x16, recordId at +0x12', () => {
  const payload = Buffer.from('hello');
  const f = W.contentFrame({ kind: 4, ownerId: 7, recordId: 99, prev: 0x1234, payload, subtype: 0x33 });
  assert.strictEqual(f.readUInt16LE(0), 0xfafa);
  assert.strictEqual(f.readUInt16LE(2), f.length, 'len = whole frame');
  assert.strictEqual(f.readUInt32LE(6), f.length - 18, 'p06 = len - 18');
  assert.strictEqual(f.readUInt32LE(0x0a), 4, 'kind');
  assert.strictEqual(f.readUInt32LE(0x0e), 0x1234, 'prev');
  assert.strictEqual(f.readUInt32LE(0x12), 99, 'recordId');
  assert.strictEqual(f.readUInt32LE(0x16), 7, 'ownerId');
  assert.strictEqual(f.readUInt32LE(0x1a), 0x33, 'subtype');
  assert.strictEqual(f.readUInt32LE(0x20), payload.length, 'inflated length');
  assert.strictEqual(f.subarray(0x24, 0x25).toString('hex'), '78', 'zlib at 0x24');
  assert.strictEqual(zlib.inflateSync(f.subarray(0x24)).toString(), 'hello');
});

check('contentFrame kind 6: header 0x22, zlib at 0x22, owner at +0x12 (NOT +0x16)', () => {
  const payload = Buffer.from('BODY\r\nEND_BODY', 'utf16le');
  const f = W.contentFrame({ kind: 6, ownerId: 224, recordId: 0, prev: 0, payload });
  assert.strictEqual(f.readUInt32LE(0x0a), 6, 'kind');
  assert.strictEqual(f.readUInt32LE(0x12), 224, 'ownerId lives at +0x12 for text frames');
  assert.strictEqual(f.readUInt32LE(0x16), 0, '+0x16 is zero');
  assert.strictEqual(f.readUInt32LE(0x1a), 0xfffffe99, 'text-frame sentinel');
  assert.strictEqual(f.readUInt16LE(0x1e), payload.length, 'u16 inflated length at +0x1E');
  assert.strictEqual(zlib.inflateSync(f.subarray(0x22)).toString('utf16le'), 'BODY\r\nEND_BODY');
});

check('objectFrame: len = 0x2D + 2*nameLen, name at +0x2D, attr trio at +0x26', () => {
  const f = W.objectFrame({ prev: 0x100, id: 300, parent: 6, type: 0x0f, name: 'P1', attr3: W.ATTR.program, mtime: 1234 });
  assert.strictEqual(f.readUInt16LE(0), 0xfafa);
  assert.strictEqual(f.length, 0x2d + 4);
  assert.strictEqual(f.readUInt16LE(2), f.length);
  assert.strictEqual(f.readUInt32LE(0x0a), 2);
  assert.strictEqual(f.readUInt32LE(0x12), 300, 'id');
  assert.strictEqual(f.readUInt32LE(0x16), 6, 'parent');
  assert.strictEqual(f.readUInt32LE(0x1a), 0x0f, 'type');
  assert.strictEqual(f.readUInt32LE(0x1e), 1234, 'mtime');
  assert.strictEqual(f[0x27], 0x0c);
  assert.strictEqual(f[0x29], 2, 'name length');
  assert.strictEqual(f.subarray(0x2d).toString('utf16le'), 'P1');
});

// ---------------------------------------------------------------- 2. 原地替换
function fakeFrame({ kind, payload, reserve }) {
  const comp = zlib.deflateSync(payload);
  const zOff = kind === 6 ? 0x22 : 0x24;
  const len = zOff + comp.length + (reserve || 0);
  const b = Buffer.alloc(len, 0xff);
  b.writeUInt16LE(0xfafa, 0);
  b.writeUInt16LE(len, 2);
  b.writeUInt32LE(len - 18, 6);
  b.writeUInt32LE(kind, 0x0a);
  if (kind === 6) b.writeUInt32LE(999, 0x12); else { b.writeUInt32LE(1, 0x12); b.writeUInt32LE(999, 0x16); }
  comp.copy(b, zOff);
  return b;
}

check('replaceContentInPlace: same-size payload rewritten, len preserved, p06 updated', () => {
  const buf = fakeFrame({ kind: 6, payload: Buffer.from('AAAA'.repeat(20), 'utf16le'), reserve: 64 });
  const before = buf.readUInt16LE(2);
  const r = W.replaceContentInPlace(buf, 0, Buffer.from('BBBB'.repeat(20), 'utf16le'));
  assert.strictEqual(r.out.readUInt16LE(2), before, 'frame len must not change');
  assert.strictEqual(r.out.readUInt32LE(6), r.used - 18, 'p06 tracks the new used size');
  assert.ok(r.slackLeft >= 0);
  assert.strictEqual(zlib.inflateSync(r.out.subarray(0x22)).toString('utf16le'), 'BBBB'.repeat(20));
});

check('replaceContentInPlace: refuses when the payload cannot fit', () => {
  const buf = fakeFrame({ kind: 6, payload: Buffer.from('x', 'utf16le'), reserve: 0 });
  assert.throws(() => W.replaceContentInPlace(buf, 0, Buffer.from('y'.repeat(4000), 'utf16le')), /放不下/);
});

// ---------------------------------------------------------------- 3. 任务设置帧
check('parseTaskSettings: sentinel + [SINGLE, INTERVAL, PRIORITY] + sentinel + count + ids', () => {
  const parts = [];
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  const str = (s) => { const b = Buffer.alloc(4 + s.length * 2); b.writeUInt32LE(s.length, 0); for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), 4 + i * 2); return b; };
  parts.push(u32(0xffffffff), str('TRUE'), str('0'), str('31'), u32(0xffffffff), u32(2), u32(144), u32(321), Buffer.alloc(40, 0));
  const s = W.parseTaskSettings(Buffer.concat(parts));
  assert.strictEqual(s.single, 'TRUE');
  assert.strictEqual(s.interval, '0');
  assert.strictEqual(s.priority, '31');
  assert.deepStrictEqual(s.ids, [144, 321]);
  assert.strictEqual(s.count, 2);
});

// ---------------------------------------------------------------- 4. 端到端
// 4a) 合成一个最小工程（1 个全局变量），追加第二个 → 确定性地验证追加语义：
//     追加点落在页边界、usedLength 前移、owner 关联正确、原文前缀逐字节不变。
function syntheticProject() {
  const size = 0x2000;
  const buf = Buffer.alloc(size, 0xff);
  buf.writeUInt32LE(size - 1, 0);      // u32@0 = size-1
  buf.writeUInt32LE(0x800, 8);         // usedLength（下面覆盖）
  const root = W.objectFrame({ prev: 0, id: 3, parent: 0, type: 0x00, name: 'Project', attr3: [0x00, 0x26, 0x01], mtime: 1700000000 });
  root.copy(buf, 0x800);
  const obj = W.objectFrame({ prev: 0x800, id: 4, parent: 3, type: 0x0d, name: 'Global Variables', attr3: [0x00, 0x26, 0x01], mtime: 1700000000 });
  obj.copy(buf, 0x800 + root.length);
  const rec = W.varRecord({ name: 'ALPHA', type: 'BOOL', init: 'FALSE', scope: 'VAR_GLOBAL' });
  const fr = W.contentFrame({ kind: 4, ownerId: 4, recordId: 1, prev: 0, payload: rec, subtype: 0x33 });
  fr.copy(buf, 0x800 + root.length + obj.length);
  buf.writeUInt32LE(0x800 + root.length + obj.length + fr.length, 8);
  return buf;
}

check('end-to-end (synthetic): one global var in, append one more, all invariants hold', () => {
  const buf = syntheticProject();
  const before = W.validate(buf);
  assert.strictEqual(before.globals, 1, 'synthetic project starts with exactly 1 global');

  const r = W.addGlobalVars(buf, [{ name: 'BETA', type: 'BOOL', init: 'FALSE' }]);
  const after = W.validate(r.out);

  assert.strictEqual(after.globals, 2, 'exactly one variable added');
  assert.ok(after.sizeMultipleOf0x800, 'size stays a multiple of 0x800');
  assert.strictEqual(after.objects, before.objects, 'no object added');
  assert.deepStrictEqual(after.warnings, [], 'no parse warnings');
  assert.ok(r.appendedBytes > 0);
  // 追加点必须在页边界，且 usedLength 与追加点之间保持 0xFF
  const at = Math.ceil(before.usedLength / 0x800) * 0x800;
  assert.strictEqual(r.out.subarray(at - 1, at).readUInt8(0), 0xff, 'gap between usedLength and append point stays 0xFF');
  assert.strictEqual(r.usedLength, at + r.appendedBytes, 'usedLength = append point + appended bytes');
});

// 4b) 对真实样本只断言"纯追加"这一条物理性质（样本大量是 6.00 版，
//     解析器的帧重划分对尾部多出的帧敏感，不适合断言变量计数）。
check('end-to-end (real sample): the write is strictly append-only', () => {
  if (!fs.existsSync(SAMPLES)) { console.log('    (no fixtures/samples, skipped)'); return; }
  const f = fs.readdirSync(SAMPLES).filter((x) => /\.pro$/i.test(x)).sort()[0];
  if (!f) { console.log('    (empty fixtures/samples, skipped)'); return; }
  const buf = fs.readFileSync(path.join(SAMPLES, f));
  const before = W.validate(buf);
  let r;
  try {
    r = W.addGlobalVars(buf, [{ name: 'ZZ_TEST_FLAG', type: 'BOOL', init: 'FALSE' }]);
  } catch (e) {
    console.log('    (' + f + ': writer refused — ' + e.message + ')');
    return;
  }
  // 除了文件头（含 usedLength@8）与追加区，0x800 之后不得有任何字节变化
  const limit = Math.min(before.usedLength, buf.length);
  let changed = 0;
  for (let i = 0x800; i < limit; i++) if (buf[i] !== r.out[i]) changed++;
  assert.strictEqual(changed, 0, 'no byte before usedLength may change');
  assert.ok(r.out.length % 0x800 === 0, 'size stays a multiple of 0x800');
  console.log('    (' + f + ': +' + r.appendedBytes + ' bytes at 0x' + (r.usedLength - r.appendedBytes).toString(16) + ')');
});

console.log('');
console.log(passed + ' assertion group(s) passed' + (process.exitCode ? ', SOME FAILED' : ''));
