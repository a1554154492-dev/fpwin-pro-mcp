#!/usr/bin/env node
'use strict';
/**
 * safety.test.js — offline assertions for the P0 safety additions:
 *   - read-only mode + MCP tool annotations
 *   - sha256 / diff_sha256 write contract, disk read-back, review.json
 *   - fpwin_verify_saved (including tamper detection)
 *   - structuredContent + pro_parse pagination
 *   - path policy (--root / --output, UNC / ADS rejection)
 *
 * Run: node test/safety.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const safety = require('../lib/safety');

const SERVER = path.join(__dirname, '..', 'server.js');
const FIXTURES = path.join(__dirname, '..', 'fixtures');
const SAMPLE = path.join(FIXTURES, 'samples', 'Flasher (Timer, LD).pro');
const OPS = [{ op: 'add_global_vars', vars: [{ name: 'QA_SAFETY_TEST', type: 'BOOL', init: 'FALSE' }] }];

let passed = 0;
function ok(name) { passed++; console.log('ok  ' + name); }

function cleanEnv(extra) {
  const env = { ...process.env };
  delete env.FPWIN_READ_ONLY;
  delete env.FPWIN_ROOTS;
  delete env.FPWIN_OUTPUT;
  return Object.assign(env, extra || {});
}

function startServer(args = [], env = {}) {
  const child = spawn(process.execPath, [SERVER, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv(env),
  });
  let buf = '';
  let stderr = '';
  let nextId = 0;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const resolve = pending.get(msg.id);
      if (resolve) { pending.delete(msg.id); resolve(msg); }
    }
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));

  function request(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error('timeout ' + method + ' stderr=' + stderr.slice(0, 500)));
      }, 30000);
      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function call(name, args = {}) {
    const msg = await request('tools/call', { name, arguments: args });
    if (msg.error) throw new Error('RPC error: ' + JSON.stringify(msg.error));
    const res = msg.result;
    let payload = null;
    try { payload = JSON.parse(res.content[0].text); } catch { payload = res.content[0].text; }
    return { res, payload };
  }
  async function close() {
    try { child.stdin.end(); } catch { /* ignore */ }
    child.kill();
    await exited;
  }
  return { request, call, close, child, getStderr: () => stderr };
}

function errorText(res) {
  return res.content && res.content[0] ? res.content[0].text : '';
}

async function main() {
  // ---- 1. lib/safety helpers -------------------------------------------------
  assert.strictEqual(safety.sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.strictEqual(safety.canonicalJson({ b: 1, a: { d: 2, c: [1, 2] } }), '{"a":{"c":[1,2],"d":2},"b":1}');
  assert.strictEqual(safety.isWithin('C:\\work\\root', 'C:\\work\\root\\a.pro'), true);
  assert.strictEqual(safety.isWithin('C:\\work\\root', 'C:\\work\\other\\a.pro'), false);
  for (const bad of ['\\\\server\\share\\a.pro', '//server/share/a.pro', 'C:\\work\\a.pro:stream', 'C:\\work\\CON', 'C:\\work\\com1.pro', 'C:relative.pro']) {
    assert.throws(() => safety.assertPlainLocalPath(bad), /UNC|alternate data stream|reserved Windows device|drive-relative/);
  }
  assert.strictEqual(safety.assertPlainLocalPath('C:\\work\\a.pro'), 'C:\\work\\a.pro');
  ok('lib/safety sha256 + canonicalJson + path helpers');

  // ---- 2. read-only mode + annotations --------------------------------------
  let s = startServer(['--read-only']);
  try {
    const init = await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'safety-test', version: '0' } });
    assert.ok(/READ-ONLY mode/.test(init.result.instructions), 'instructions mention read-only');
    const list = await s.request('tools/list', {});
    const tools = list.result.tools;
    const names = tools.map((t) => t.name);
    assert.strictEqual(tools.length, 10, 'read-only tool count: ' + tools.length);
    for (const hidden of ['fpwin_pro_write', 'fpwin_plc_write', 'fpwin_open_project', 'fpwin_snapshot', 'fpwin_variables_apply']) {
      assert.ok(!names.includes(hidden), hidden + ' must be hidden in read-only mode');
    }
    assert.ok(names.includes('fpwin_verify_saved'));
    for (const t of tools) assert.strictEqual(t.annotations.readOnlyHint, true, t.name + ' readOnlyHint');
    const parsed = await s.call('fpwin_pro_parse', { file: SAMPLE, maxObjects: 1 });
    assert.strictEqual(parsed.res.isError, undefined);
    assert.ok(parsed.res.structuredContent, 'structuredContent is present');
    assert.strictEqual(parsed.res.structuredContent.sha256, parsed.payload.sha256);
    assert.strictEqual(parsed.res.structuredContent.pagination.lists.pous.total, 2);
    assert.strictEqual(parsed.payload.pous.length, 1);
    const denied = await s.call('fpwin_pro_write', { file: SAMPLE, ops: OPS });
    assert.strictEqual(denied.res.isError, true);
    assert.ok(/read-only mode/.test(errorText(denied.res)));
  } finally { await s.close(); }
  ok('--read-only hides mutating tools, refuses calls, keeps read tools + annotations');

  // ---- 3. env read-only + annotations in write mode --------------------------
  s = startServer([], { FPWIN_READ_ONLY: '1' });
  try {
    const list = await s.request('tools/list', {});
    assert.strictEqual(list.result.tools.length, 10);
  } finally { await s.close(); }
  s = startServer();
  try {
    const list = await s.request('tools/list', {});
    const tools = list.result.tools;
    assert.strictEqual(tools.length, 19, 'write-mode tool count');
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.deepStrictEqual(by.fpwin_pro_parse.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    assert.deepStrictEqual(by.fpwin_pro_write.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    assert.deepStrictEqual(by.fpwin_plc_write.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    assert.deepStrictEqual(by.fpwin_verify_saved.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  } finally { await s.close(); }
  ok('FPWIN_READ_ONLY env works; annotations reflect mutating/destructive/network tools');

  // ---- 4. pro_parse pagination ------------------------------------------------
  s = startServer();
  try {
    const all = await s.call('fpwin_pro_parse', { file: SAMPLE, maxObjects: 100 });
    const p0 = all.payload.pagination.lists.pous;
    assert.strictEqual(all.payload.pagination.offset, 0);
    assert.strictEqual(all.payload.pagination.limit, 100);
    assert.strictEqual(p0.total, 2);
    assert.strictEqual(p0.returned, 2);
    assert.strictEqual(p0.next_offset, null);
    const page1 = await s.call('fpwin_pro_parse', { file: SAMPLE, maxObjects: 1, offset: 1 });
    assert.strictEqual(page1.payload.pous.length, 1);
    assert.strictEqual(page1.payload.pous[0].name, all.payload.pous[1].name);
    assert.deepStrictEqual(page1.payload.pagination.lists.pous, { total: 2, returned: 1, next_offset: null });
    assert.strictEqual(page1.payload.sha256, all.payload.sha256);
    const bad = await s.call('fpwin_pro_parse', { file: SAMPLE, offset: -1 });
    assert.strictEqual(bad.res.isError, true);
  } finally { await s.close(); }
  ok('fpwin_pro_parse pagination + sha256 + structuredContent');

  // ---- 5. write flow: dryRun -> token -> atomic write -> manifest -> verify --
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpwin-safety-'));
  try {
    s = startServer(['--output', outDir]);
    try {
      const parsed = await s.call('fpwin_pro_parse', { file: SAMPLE });
      const sha = parsed.payload.sha256;
      const out = path.join(outDir, 'Flasher_safe.pro');
      const dry = await s.call('fpwin_pro_write', { file: SAMPLE, ops: OPS, dryRun: true, expected_sha256: sha });
      assert.strictEqual(dry.res.isError, undefined);
      assert.strictEqual(dry.payload.ok, true);
      assert.strictEqual(dry.payload.dryRun, true);
      assert.strictEqual(dry.payload.diff.globals.delta, 1);
      assert.strictEqual(dry.payload.diff.pous.added.length, 0);
      assert.match(dry.payload.diff_sha256, /^[0-9a-f]{64}$/);
      assert.strictEqual(fs.existsSync(out), false, 'dryRun must not write');

      const noToken = await s.call('fpwin_pro_write', { file: SAMPLE, ops: OPS, out, expected_sha256: sha });
      assert.strictEqual(noToken.res.isError, true);
      assert.ok(/diff_sha256 is required/.test(errorText(noToken.res)));

      const badSha = await s.call('fpwin_pro_write', { file: SAMPLE, ops: OPS, dryRun: true, expected_sha256: '0'.repeat(64) });
      assert.strictEqual(badSha.res.isError, true);
      assert.ok(/source \.pro changed/.test(errorText(badSha.res)));

      const badToken = await s.call('fpwin_pro_write', { file: SAMPLE, ops: OPS, out, expected_sha256: sha, diff_sha256: '1'.repeat(64) });
      assert.strictEqual(badToken.res.isError, true);
      assert.ok(/does not match/.test(errorText(badToken.res)));

      // a changed op set must not reuse the preview token
      const otherOps = [{ op: 'add_global_vars', vars: [{ name: 'QA_OTHER_VAR', type: 'BOOL', init: 'FALSE' }] }];
      const reused = await s.call('fpwin_pro_write', { file: SAMPLE, ops: otherOps, out, expected_sha256: sha, diff_sha256: dry.payload.diff_sha256 });
      assert.strictEqual(reused.res.isError, true);

      const wr = await s.call('fpwin_pro_write', { file: SAMPLE, ops: OPS, out, expected_sha256: sha, diff_sha256: dry.payload.diff_sha256 });
      assert.strictEqual(wr.res.isError, undefined, errorText(wr.res));
      assert.strictEqual(wr.payload.ok, true);
      assert.strictEqual(fs.existsSync(out), true);
      assert.strictEqual(fs.existsSync(out + '.review.json'), true);
      assert.strictEqual(wr.payload.output_sha256, safety.sha256(fs.readFileSync(out)));
      assert.notStrictEqual(wr.payload.output_sha256, sha);
      const manifest = JSON.parse(fs.readFileSync(out + '.review.json', 'utf8'));
      assert.strictEqual(manifest.manifest_version, 1);
      assert.strictEqual(manifest.source.sha256, sha);
      assert.strictEqual(manifest.output.sha256, wr.payload.output_sha256);
      assert.strictEqual(manifest.requires_full_compile, true);
      assert.strictEqual(manifest.compiled_by_mcp, false);
      assert.strictEqual(fs.existsSync(path.join(outDir, 'Flasher_safe.pro.tmp')), false);

      const verified = await s.call('fpwin_verify_saved', { file: out });
      assert.strictEqual(verified.payload.ok, true, JSON.stringify(verified.payload.checks));
      assert.strictEqual(verified.payload.actual_sha256, wr.payload.output_sha256);
      assert.strictEqual(verified.payload.source.same_as_recorded, true);

      const again = await s.call('fpwin_pro_write', { file: SAMPLE, ops: OPS, out, expected_sha256: sha, diff_sha256: dry.payload.diff_sha256 });
      assert.strictEqual(again.res.isError, true);
      assert.ok(/out exists/.test(errorText(again.res)));

      // tamper with the output: verification must fail on hash + re-parse
      fs.writeFileSync(out, Buffer.concat([fs.readFileSync(out), Buffer.from('x')]));
      const tampered = await s.call('fpwin_verify_saved', { file: out });
      assert.strictEqual(tampered.payload.ok, false);
      assert.strictEqual(tampered.payload.checks.output_sha_matches, false);
      assert.strictEqual(tampered.payload.checks.parse_ok, false);

      // missing manifest is a clear error
      const noManifest = await s.call('fpwin_verify_saved', { file: SAMPLE });
      assert.strictEqual(noManifest.res.isError, true);
    } finally { await s.close(); }
  } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
  ok('dryRun token contract, atomic write, review.json, verify_saved and tamper detection');

  // ---- 6. path fences ---------------------------------------------------------
  const outDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fpwin-policy-'));
  try {
    s = startServer(['--root', FIXTURES, '--output', outDir2]);
    try {
      const inside = await s.call('fpwin_pro_parse', { file: SAMPLE, maxObjects: 1 });
      assert.strictEqual(inside.res.isError, undefined);
      const relative = await s.call('fpwin_pro_parse', { file: 'samples/Flasher (Timer, LD).pro', maxObjects: 1 });
      assert.strictEqual(relative.res.isError, undefined, 'relative input resolves against the first root');
      assert.strictEqual(relative.payload.sha256, inside.payload.sha256);
      const outside = await s.call('fpwin_pro_parse', { file: SERVER });
      assert.strictEqual(outside.res.isError, true);
      assert.ok(/outside the configured roots/.test(errorText(outside.res)));
      const badOut = await s.call('fpwin_pro_write', {
        file: SAMPLE, ops: OPS, out: path.join(FIXTURES, 'should-not-exist.pro'),
        expected_sha256: inside.payload.sha256, diff_sha256: 'x',
      });
      assert.strictEqual(badOut.res.isError, true);
      assert.ok(/inside the configured output directory/.test(errorText(badOut.res)));
      assert.strictEqual(fs.existsSync(path.join(FIXTURES, 'should-not-exist.pro')), false);
      const unc = await s.call('fpwin_pro_parse', { file: '\\\\server\\share\\a.pro' });
      assert.strictEqual(unc.res.isError, true);
      assert.ok(/UNC\/network path/.test(errorText(unc.res)));
      const ads = await s.call('fpwin_pro_parse', { file: 'C:\\work\\a.pro:stream' });
      assert.strictEqual(ads.res.isError, true);
      assert.ok(/alternate data stream/.test(errorText(ads.res)));
    } finally { await s.close(); }
  } finally { fs.rmSync(outDir2, { recursive: true, force: true }); }
  ok('--root/--output fences + UNC/ADS rejection');

  console.log('\n' + passed + ' safety test group(s) passed');
}

main().catch((e) => { console.error('FAIL', e && e.stack || e); process.exit(1); });
