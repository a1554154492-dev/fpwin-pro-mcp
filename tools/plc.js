#!/usr/bin/env node
'use strict';
/**
 * tools/plc.js - command-line front end for the MEWTOCOL-COM client.
 *
 *   node tools/plc.js probe   [--host IP] [--port 5007] [--serial COM6]
 *   node tools/plc.js status  --host IP [--udp] [--station 1] [--timeout 2000]
 *   node tools/plc.js status  --serial COM6 [--baud 115200] [--parity none]
 *   node tools/plc.js read    --host IP [--dt 0:8] [--r 0:4] [--x 0:8] [--y 0:8] [--sd 0:2]
 *   node tools/plc.js write   --host IP [--dt 0=100,200] [--r 0=1,0]
 *   node tools/plc.js monitor --host IP [--dt 0:2] [--samples 5] [--interval 1000]
 *   node tools/plc.js mock    [--port 15007] [--udp]
 *
 * Reach the PLC over Ethernet/SCU (TCP/UDP, default port 5007) or over a COM
 * port (--serial COM6: the FP-XH USB cable "PIDSX PLC USB-COM", or RS232C COM0
 * through a USB-RS232 adapter; serial fights through tools/serial-bridge.ps1).
 */
const { toolPlcStatus, toolPlcRead, toolPlcWrite, toolPlcMonitor, toolPlcProbe } = require('../server.js');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
function has(name) { return process.argv.includes('--' + name); }

function conn() {
  const com = arg('serial', arg('com'));
  if (com) {
    return {
      transport: 'serial',
      com: String(com),
      baud: Number(arg('baud', 115200)),
      parity: String(arg('parity', 'none')),
      dataBits: Number(arg('databits', 8)),
      stopBits: String(arg('stopbits', 'one')),
      station: Number(arg('station', 1)),
      timeoutMs: Number(arg('timeout', 2000)),
    };
  }
  const host = arg('host');
  if (!host) throw new Error('--host or --serial is required');
  return {
    host,
    port: arg('port', 5007),
    transport: has('udp') ? 'udp' : 'tcp',
    station: Number(arg('station', 1)),
    timeoutMs: Number(arg('timeout', 2000)),
  };
}
function areaSpec(flag) {
  const v = arg(flag);
  if (!v) return null;
  const [a, b] = String(v).split(':');
  return { area: flag.toUpperCase(), address: Number(a), count: b === undefined ? 1 : Number(b) };
}
function points() {
  const out = ['dt', 'r', 'x', 'y', 'sd'].map(areaSpec).filter(Boolean);
  if (!out.length) throw new Error('give at least one area, e.g. --dt 0:8');
  return out;
}
function writes() {
  const out = [];
  for (const area of ['dt', 'r', 'x', 'y', 'sd']) {
    const v = arg(area);
    if (!v || v === true) continue;
    const [a, b] = String(v).split('=');
    out.push({ area: area.toUpperCase(), address: Number(a), values: String(b).split(',').map(Number) });
  }
  if (!out.length) throw new Error('give at least one write, e.g. --dt 0=100,200');
  return out;
}

(async () => {
  const cmd = process.argv[2];
  try {
    let out;
    if (cmd === 'probe') {
      const probe = { host: arg('host'), port: arg('port', 5007), station: Number(arg('station', 1)) };
      const com = arg('serial', arg('com'));
      if (com) {
        probe.com = String(com);
        probe.transport = 'serial';
        probe.baud = Number(arg('baud', 115200));
        probe.parity = String(arg('parity', 'none'));
        probe.dataBits = Number(arg('databits', 8));
        probe.stopBits = String(arg('stopbits', 'one'));
      }
      out = await toolPlcProbe(probe);
    } else if (cmd === 'mock') {
      const port = Number(arg('port', 15007));
      const { startMock } = require('./mockplc');
      const mock = startMock({ port, transport: has('udp') ? 'udp' : 'tcp', station: 1, verbose: has('verbose') });
      await mock.ready;
      mock.areas.dt[0] = 1234;
      mock.areas.dt[1] = 5678;
      console.log(`mock PLC listening on ${mock.transport} port ${mock.port} (station 1); Ctrl+C to stop`);
      process.on('SIGINT', async () => { await mock.close(); process.exit(0); });
      return;
    } else if (cmd === 'status') {
      out = await toolPlcStatus(conn());
    } else if (cmd === 'read') {
      out = await toolPlcRead({ ...conn(), points: points() });
    } else if (cmd === 'write') {
      out = await toolPlcWrite({ ...conn(), writes: writes() });
    } else if (cmd === 'monitor') {
      out = await toolPlcMonitor({ ...conn(), points: points(), samples: Number(arg('samples', 5)), intervalMs: Number(arg('interval', 1000)) });
    } else {
      console.error('usage: node tools/plc.js probe|status|read|write|monitor|mock ...');
      process.exit(2);
    }
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } catch (e) {
    console.error((e.code ? e.code + ': ' : '') + e.message);
    process.exit(1);
  }
})();
