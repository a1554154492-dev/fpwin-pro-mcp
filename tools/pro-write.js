#!/usr/bin/env node
// tools/pro-write.js —— .pro 写入 CLI（薄封装，实现在 lib/prowrite.js）
//
// 用法：
//   node tools/pro-write.js <in.pro> <out.pro> --globals-scan
//   node tools/pro-write.js <in.pro> <out.pro> --copy <模板.pro>:<POU名> [--decls decls.json]
//   node tools/pro-write.js <in.pro> <out.pro> --ops ops.json
//   node tools/pro-write.js <in.pro> <out.pro> --dry            # 只算不写
//
// 说明：永远写到 <out.pro>，不提供原地写入。写完立即用 lib/proparse.js 回读校验并打印前后对比。
const fs = require('fs');
const path = require('path');
const PRI = require('../lib/prowrite');

const argv = process.argv.slice(2);
if (argv.length < 2) {
  console.error('usage: node tools/pro-write.js <in.pro> <out.pro> [--globals-scan] [--copy tpl.pro:POU] [--decls f.json] [--ops f.json] [--dry]');
  process.exit(2);
}
const inFile = path.resolve(argv[0]);
const outFile = path.resolve(argv[1]);
const flag = (n) => argv.includes(n);
const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

if (!fs.existsSync(inFile)) { console.error('file not found: ' + inFile); process.exit(2); }

const ops = [];
if (flag('--globals-scan')) ops.push({ op: 'add_global_vars', preset: 'scan' });

const opsFile = val('--ops');
if (opsFile) {
  const j = JSON.parse(fs.readFileSync(opsFile, 'utf8'));
  Array.isArray(j) ? ops.push(...j) : ops.push(j);
}

const copy = val('--copy');
if (copy) {
  const idx = copy.lastIndexOf(':');
  if (idx < 0) { console.error('--copy 需要 <file.pro>:<POU名>'); process.exit(2); }
  const from = copy.slice(0, idx);
  const name = copy.slice(idx + 1);
  const op = { op: 'copy_program_from', from, name };
  const declsFile = val('--decls');
  if (declsFile) op.decls = JSON.parse(fs.readFileSync(declsFile, 'utf8'));
  ops.push(op);
}

if (!ops.length) { console.error('没有任何操作（--globals-scan / --copy / --ops 至少给一个）'); process.exit(2); }

const src = fs.readFileSync(inFile);
const before = PRI.validate(src);
const { buf, steps } = PRI.applyOps(src, ops);
const after = PRI.validate(buf);

console.log('== steps ==');
for (const s of steps) console.log('  ' + JSON.stringify(s));
console.log('== before ==', JSON.stringify(before));
console.log('== after  ==', JSON.stringify(after));

if (after.size % 0x800 !== 0) { console.error('!! 输出尺寸不是 0x800 倍数，拒绝写出'); process.exit(1); }

if (flag('--dry')) {
  console.log('(dry run, 未写出)');
} else {
  fs.writeFileSync(outFile, buf);
  console.log('written:', outFile, buf.length, 'bytes');
}
