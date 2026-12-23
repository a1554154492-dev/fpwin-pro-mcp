'use strict';

/**
 * test/serial-transport.test.js
 *
 * Tests the serial transport of lib/mewtocol.js (transport: 'serial') without
 * hardware: the client spawns test/fake-serial-bridge.js instead of
 * tools/serial-bridge.ps1, which answers with the in-memory mock PLC.
 *
 * What is covered: option validation, bridge startup (ready line), open failure
 * reporting, RT/RD/WD/RCS round trips through the line protocol, timeouts when
 * the port stays silent, and clean shutdown (the child process is gone).
 *
 * The real PowerShell bridge against a physical COM port is exercised by
 *   node tools/plc.js status --serial COM6
 *
 * Run:  node test/serial-transport.test.js
 * Exit: 0 = all tests passed, 1 = at least one failure.
 */

const assert = require('assert');
const path = require('path');
const { createClient } = require('../lib/mewtocol');

const FAKE = path.join(__dirname, 'fake-serial-bridge.js');
const BRIDGE = [process.execPath, FAKE];

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write('  ok   ' + name + '\n');
  } catch (err) {
    results.push({ name, ok: false, err });
    process.stdout.write('  FAIL ' + name + '\n       ' + (err && err.message ? err.message : err) + '\n');
  }
}

function client(extra) {
  return createClient(Object.assign({ transport: 'serial', com: 'COM9', bridgeCommand: BRIDGE, timeoutMs: 1500 }, extra));
}

(async () => {
  process.stdout.write('serial transport (fake bridge, no hardware)\n');

  await test('serial without com is rejected', async () => {
    assert.throws(() => createClient({ transport: 'serial' }), /com/i);
  });

  await test('bad parity is rejected', async () => {
    assert.throws(() => createClient({ transport: 'serial', com: 'COM9', parity: 'banana' }), /parity/i);
  });

  await test('bad baud is rejected', async () => {
    assert.throws(() => createClient({ transport: 'serial', com: 'COM9', baud: 12 }), /baud/i);
  });

  await test('non serial transports still need host', async () => {
    assert.throws(() => createClient({ transport: 'tcp' }), /host/i);
  });

  await test('open + RT status + RD + WD readback + RCS', async () => {
    const c = client();
    await c.open();
    assert.strictEqual(c.isOpen, true);
    assert.strictEqual(c.com, 'COM9');
    assert.deepStrictEqual(c.serialSettings, { baud: 115200, parity: 'None', dataBits: 8, stopBits: 'One' });
    try {
      const status = await c.readStatus();
      assert.ok(typeof status.cpuType === 'string' && status.cpuType.length >= 2, 'cpuType present');
      assert.ok(status.raw.startsWith('%01$RT'), 'RT response frame: ' + status.raw);

      assert.deepStrictEqual(await c.readDT(0, 2), [1234, 5678]);

      await c.writeDT(10, [42, 65535]);
      assert.deepStrictEqual(await c.readDT(10, 2), [42, 65535]);

      assert.deepStrictEqual(await c.readR(0, 1), [1]);

      const w = await c.writeR(3, [1, 0]);
      assert.strictEqual(w.ok, true);
      assert.strictEqual(w.command, 'WCS');
    } finally {
      c.close();
    }
  });

  await test('multi frame read is split and reassembled over serial', async () => {
    const c = client();
    await c.open();
    try {
      await c.writeDT(100, Array.from({ length: 40 }, (_, i) => i + 1));
      const back = await c.readDT(100, 40);
      assert.strictEqual(back.length, 40);
      assert.deepStrictEqual(back.slice(0, 3), [1, 2, 3]);
      assert.deepStrictEqual(back.slice(-2), [39, 40]);
    } finally {
      c.close();
    }
  });

  await test('silent port becomes a TIMEOUT error, not a hang', async () => {
    const c = createClient({
      transport: 'serial',
      com: 'COM9',
      bridgeCommand: [process.execPath, FAKE, 'silent'],
      timeoutMs: 600,
    });
    await c.open();
    try {
      await assert.rejects(() => c.readStatus(), (err) => {
        assert.strictEqual(err.code, 'TIMEOUT');
        assert.ok(/COM9/.test(err.message), 'message names the port: ' + err.message);
        return true;
      });
    } finally {
      c.close();
    }
  });

  await test('missing/busy port is reported as TRANSPORT_ERROR on open', async () => {
    const c = createClient({
      transport: 'serial',
      com: 'COM9',
      bridgeCommand: [process.execPath, FAKE, 'failopen'],
      timeoutMs: 1500,
    });
    await assert.rejects(() => c.open(), (err) => {
      assert.strictEqual(err.code, 'TRANSPORT_ERROR');
      assert.ok(/open failed/.test(err.message), 'message carries the bridge reason: ' + err.message);
      return true;
    });
    assert.strictEqual(c.isOpen, false);
    c.close();
  });

  await test('requests after close fail with CLOSED/TRANSPORT, never hang', async () => {
    const c = client();
    await c.open();
    c.close();
    await assert.rejects(() => c.readStatus(), (err) => err.code === 'NOT_OPEN' || err.code === 'CLOSED' || err.code === 'TRANSPORT_ERROR');
  });

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`);
  if (failed.length) {
    for (const f of failed) {
      if (f.err && f.err.stack) process.stdout.write('\n' + f.name + '\n' + f.err.stack + '\n');
    }
    process.exitCode = 1;
  }
  // The killed bridge children keep no handles open; let the event loop settle.
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
})();
