#!/usr/bin/env node
'use strict';
/**
 * test/fake-serial-bridge.js
 *
 * Stand in for tools/serial-bridge.ps1 in the test suite: speaks the same
 * line protocol ({"tx":...} -> {"rx":...}) but answers with the in-memory mock
 * PLC from tools/mockplc.js instead of opening a COM port. That way the serial
 * code path of lib/mewtocol.js (spawn, framing, timeout, close) is tested
 * without hardware.
 *
 * env:
 *   FAKE_SERIAL_SILENT=1     never answer (drives the timeout branch)
 *   FAKE_SERIAL_FAIL_OPEN=1  fail at startup like a busy/missing COM port
 * The same two modes are also selectable as the first argument
 * ("silent" / "failopen") so a test can spawn several clients at once.
 */
const readline = require('readline');
const { processRequest, createAreas } = require('../tools/mockplc');

const mode = String(process.argv[2] || '').toLowerCase();
const SILENT = mode === 'silent' || process.env.FAKE_SERIAL_SILENT === '1';
const FAIL_OPEN = mode === 'failopen' || process.env.FAKE_SERIAL_FAIL_OPEN === '1';

const stationStr = '01';
const areas = createAreas();
areas.dt[0] = 1234;
areas.dt[1] = 5678;
areas.r[0] = 1;
const ctx = { areas, state: { requests: [], responses: [] }, stationStr, sdBase: 90000 };

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

if (FAIL_OPEN) {
  send({ id: 0, error: 'open failed: fake port busy (test)' });
  process.exit(1);
}

send({ ready: true, port: 'FAKE', baud: 115200, parity: 'None', dataBits: 8, stopBits: 'One' });

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let req;
  try {
    req = JSON.parse(text);
  } catch {
    send({ id: 0, error: 'bad request line' });
    return;
  }
  const started = Date.now();
  if (SILENT) {
    send({ id: req.id, rx: '', ms: Date.now() - started });
    return;
  }
  const reply = processRequest(String(req.tx || ''), ctx);
  send({ id: req.id, rx: reply || '', ms: Date.now() - started });
});
