#!/usr/bin/env node
'use strict';
/**
 * test/plc-tools.test.js - end-to-end tests of the MCP tool handlers against the
 * byte-accurate mock PLC (tools/mockplc.js). No hardware needed; the same handlers
 * are what talk to a real PLC once one answers on TCP/UDP 5007.
 *
 * Run: node test/plc-tools.test.js
 */
const assert = require('assert');
const { startMock } = require('../tools/mockplc');
const {
  toolPlcStatus, toolPlcRead, toolPlcWrite, toolPlcMonitor, toolPlcProbe,
} = require('../server.js');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok  ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL ' + name + ': ' + e.message);
  }
}

(async () => {
  const mock = startMock({ port: 0, transport: 'tcp', station: 1 });
  await mock.ready;
  const base = { host: '127.0.0.1', port: mock.port, transport: 'tcp', station: 1 };

  await check('plc_status decodes RT (RUN mode, no error)', async () => {
    const r = await toolPlcStatus(base);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status.runMode, true);
    assert.strictEqual(r.status.errorFlag, 0);
    assert.match(r.status.cpuType, /^[0-9A-F]{2}$/);
  });

  await check('plc_read reads DT words and R bits', async () => {
    mock.areas.dt[0] = 111;
    mock.areas.dt[1] = 222;
    mock.areas.r[0] = 1;
    mock.areas.r[1] = 0;
    const r = await toolPlcRead({ ...base, points: [{ area: 'DT', address: 0, count: 2 }, { area: 'R', address: 0, count: 2 }] });
    assert.deepStrictEqual(r.values[0].values, [111, 222]);
    assert.deepStrictEqual(r.values[1].values, [1, 0]);
  });

  await check('plc_write then plc_read round-trips DT and R', async () => {
    await toolPlcWrite({ ...base, writes: [{ area: 'DT', address: 20, values: [42, 65535] }, { area: 'R', address: 5, values: [1, 0, 1] }] });
    const r = await toolPlcRead({ ...base, points: [{ area: 'DT', address: 20, count: 2 }, { area: 'R', address: 5, count: 3 }] });
    assert.deepStrictEqual(r.values[0].values, [42, 65535]);
    assert.deepStrictEqual(r.values[1].values, [1, 0, 1]);
  });

  await check('plc_read splits counts above 27 words', async () => {
    for (let i = 0; i < 40; i++) mock.areas.dt[100 + i] = 1000 + i;
    const r = await toolPlcRead({ ...base, points: [{ area: 'DT', address: 100, count: 40 }] });
    assert.strictEqual(r.values[0].values.length, 40);
    assert.strictEqual(r.values[0].values[0], 1000);
    assert.strictEqual(r.values[0].values[39], 1039);
  });

  await check('plc_write rejects out-of-range addresses with the PLC error code', async () => {
    await assert.rejects(
      () => toolPlcWrite({ ...base, writes: [{ area: 'DT', address: 99999, values: [1] }] }),
      (e) => /PLC_ERROR|66/.test(e.code + ' ' + e.message)
    );
  });

  await check('plc_monitor returns N timestamped samples', async () => {
    mock.areas.dt[200] = 7;
    const r = await toolPlcMonitor({ ...base, points: [{ area: 'DT', address: 200, count: 1 }], samples: 3, intervalMs: 100 });
    assert.strictEqual(r.samples.length, 3);
    for (const s of r.samples) assert.deepStrictEqual(s.values[0].values, [7]);
    assert.ok(r.samples[0].t <= r.samples[2].t);
  });

  await check('plc_probe detects the MEWTOCOL TCP endpoint and lists COM ports', async () => {
    const r = await toolPlcProbe({ host: '127.0.0.1', port: mock.port });
    assert.strictEqual(r.ready, 'tcp');
    assert.ok(Array.isArray(r.serialPorts));
    assert.ok(r.nextSteps.length > 0);
  });

  await check('plc tools surface a timeout for a closed port', async () => {
    await assert.rejects(
      () => toolPlcStatus({ host: '127.0.0.1', port: 1, transport: 'tcp', timeoutMs: 300 }),
      (e) => /TIMEOUT|ECONNREFUSED/.test(e.code || e.message)
    );
  });

  await mock.close();
  console.log('---');
  console.log(`passed=${passed} failed=${failed}`);
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  process.exit(1);
});

