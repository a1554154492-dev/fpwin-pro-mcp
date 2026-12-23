#!/usr/bin/env node
/**
 * FPWIN Pro MCP server (Panasonic Control FPWIN Pro 7 / CoDeSys 2.3 lineage).
 *
 * Derived by REA-assisted reverse engineering of the local installation:
 *  - D:\FP7752\Mak\fpwinpro.exe is a 32-bit MFC bootstrap that hands control to sc_app.dll
 *    (CSCApp). There is no registered COM automation server.
 *  - sc_app.dll exposes CCommandLine / CBatchMode / CVersionControl; switch literals found in
 *    the image: checkonly, nologo, autorecover, create_snapshot_from_file_project,
 *    create_snapshot_from_plc_project, and the CCommandLine flags IsBatchMode /
 *    IsCommandLineFile / ShallBeInvisibleAndTerminateAfterSnapshotCreation.
 *  - Verified behaviour of this build:
 *      fpwinpro.exe <project.pro>                          -> GUI opens project
 *      fpwinpro.exe create_snapshot_from_file_project <p>   -> converts/writes <p>.pro, <p>.log, <p>.ini
 *      fpwinpro.exe /batch "<commands>"                     -> batch command parser (errors surface as dialogs)
 *  - Project interchange formats: .asc (CoDeSys ASCII export, BEGIN_OBJECT ... END_OBJECT),
 *    .pro (block container with SCOBJ_TAB / SCCONT_TAB / SCDECL_TAB / SCCOM_TAB / SCCRL_TAB tables).
 *
 * Transport: MCP stdio (newline-delimited JSON-RPC 2.0). No third-party dependencies.
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const safety = require('./lib/safety');
const prowrite = require('./lib/prowrite');
const {
  parseProject, walk, pous, extractContents, pouSource, pouDeclarations, pouLanguage,
  duts, dutDeclarations, globalVariables, tasks, sfcCharts,
} = require('./lib/proparse');

const SERVER_NAME = 'fpwin-pro-mcp';
const SERVER_VERSION = '0.1.0';

// ---------------------------------------------------------------------------
// Mode and path configuration (P0-1 / P0-5)
//   node server.js --read-only [--root DIR ...] [--output DIR]
//   env: FPWIN_READ_ONLY=1, FPWIN_ROOTS=A;B, FPWIN_OUTPUT=DIR
// --read-only hides every mutating tool from tools/list and refuses calls.
// --root/--output are optional: without them paths stay unrestricted (the
// historical behaviour), with them inputs are confined to roots/output and
// every new file written by fpwin_pro_write / fpwin_snapshot / CSV export must
// live under the output directory.
// ---------------------------------------------------------------------------
function optionValues(argv, flag) {
  const values = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1]) { values.push(argv[i + 1]); i++; }
  }
  return values;
}
function optionValue(argv, flag) {
  const values = optionValues(argv, flag);
  return values.length ? values[values.length - 1] : null;
}
const ARGV = process.argv.slice(2);
const READ_ONLY = ARGV.includes('--read-only') || /^(1|true|yes|on)$/i.test(String(process.env.FPWIN_READ_ONLY || ''));
const CONFIG_ROOTS = [...optionValues(ARGV, '--root'), ...String(process.env.FPWIN_ROOTS || '').split(path.delimiter).filter(Boolean)]
  .map((p) => path.resolve(p));
const _output = optionValue(ARGV, '--output') || process.env.FPWIN_OUTPUT || null;
const CONFIG_OUTPUT = _output ? path.resolve(_output) : null;

function checkInputPath(raw, label = 'file') {
  safety.assertPlainLocalPath(raw, label);
  // With configured roots, relative input paths resolve against the first root
  // (the upstream convention); otherwise they keep resolving against the cwd.
  const abs = path.isAbsolute(raw)
    ? path.resolve(raw)
    : (CONFIG_ROOTS.length ? path.resolve(CONFIG_ROOTS[0], raw) : path.resolve(raw));
  if (CONFIG_ROOTS.length) {
    const ok = CONFIG_ROOTS.some((r) => safety.isWithin(r, abs)) ||
      (CONFIG_OUTPUT && safety.isWithin(CONFIG_OUTPUT, abs));
    if (!ok) throw new Error(`${label} is outside the configured roots: ${abs} (roots: ${CONFIG_ROOTS.join('; ')})`);
  }
  return abs;
}

function checkOutputPath(raw, label = 'out') {
  safety.assertPlainLocalPath(raw, label);
  const abs = path.isAbsolute(raw)
    ? path.resolve(raw)
    : (CONFIG_OUTPUT ? path.resolve(CONFIG_OUTPUT, raw) : path.resolve(raw));
  if (CONFIG_OUTPUT && !safety.isWithin(CONFIG_OUTPUT, abs)) {
    throw new Error(`${label} must be inside the configured output directory (${CONFIG_OUTPUT}): ${abs}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Installation discovery
// ---------------------------------------------------------------------------

const INSTALL_CANDIDATES = [
  'D:\\FP7752',
  'C:\\Program Files (x86)\\Panasonic-ID SUNX Control\\FPWIN Pro 7',
  'C:\\Program Files\\Panasonic-ID SUNX Control\\FPWIN Pro 7',
];

function readRegistry(value) {
  const r = spawnSync('reg', ['query', value, '/s'], { encoding: 'latin1', windowsHide: true });
  return r.status === 0 ? r.stdout : '';
}

function findInstall() {
  const explicit = process.env.FPWIN_ROOT;
  const roots = explicit ? [explicit, ...INSTALL_CANDIDATES] : INSTALL_CANDIDATES;
  for (const root of roots) {
    const exe = path.join(root, 'Mak', 'fpwinpro.exe');
    if (fs.existsSync(exe)) return { root, exe, makDir: path.join(root, 'Mak') };
  }
  // Registry fallback: install dir recorded by the installer.
  const reg = readRegistry('HKLM\\SOFTWARE\\WOW6432Node\\Panasonic-ID SUNX Control\\Control FPWIN Pro 7');
  const m = reg.match(/InstallLocation\s+REG_SZ\s+(.+)/i);
  if (m) {
    const root = m[1].trim().replace(/\\+$/, '');
    const exe = path.join(root, 'Mak', 'fpwinpro.exe');
    if (fs.existsSync(exe)) return { root, exe, makDir: path.join(root, 'Mak') };
  }
  return null;
}

function peSummary(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(0x400);
    fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    if (head.readUInt16LE(0) !== 0x5a4d) return null;
    const peOff = head.readUInt32LE(0x3c);
    if (head.readUInt32LE(peOff) !== 0x4550) return null;
    const machine = head.readUInt16LE(peOff + 4);
    const optMagic = head.readUInt16LE(peOff + 24);
    return {
      machine: '0x' + machine.toString(16).padStart(4, '0'),
      bits: optMagic === 0x20b ? 64 : 32,
      format: optMagic === 0x20b ? 'pe32+' : 'pe32',
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// PowerShell helpers (Win32 window / 32-bit loader probes)
// ---------------------------------------------------------------------------

const HERE = __dirname;
const SYSWOW64_PS = 'C:\\Windows\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe';
const NATIVE_PS = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

function runPowerShell(script, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const exe = script === 'syswow64' ? SYSWOW64_PS : NATIVE_PS;
    const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ...args],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => { err += 'SPAWN ' + e.message; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (process.env.FPWIN_MCP_DEBUG) {
        console.error(`[ps] ${path.basename(args[0] || '')} ${args.slice(1).join(' ')} -> code=${code} out=${out.length}B err=${err.slice(0, 300)}`);
      }
      resolve({ code, stdout: out.trim(), stderr: err.trim() });
    });
  });
}

function listWindows(pid) {
  return runPowerShell('native', [path.join(HERE, 'winui.ps1'), '-Mode', 'list', '-TargetPid', String(pid)]);
}

function clickDialogButton(pid, buttonText) {
  return runPowerShell('native', [path.join(HERE, 'winui.ps1'), '-Mode', 'click', '-TargetPid', String(pid), '-Button', buttonText]);
}

function probe32Dll(dllPath) {
  return runPowerShell('syswow64', [path.join(HERE, 'probe32.ps1'), '-DllPath', dllPath], 20000);
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function launch(exe, args, cwd) {
  return spawn(exe, args, { cwd, windowsHide: false, detached: false, stdio: 'ignore' });
}

function killTree(child) {
  try {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  } catch {}
}

function dirSnapshot(dir) {
  const map = new Map();
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return map; }
  for (const e of entries) {
    if (!e.isFile()) continue;
    const p = path.join(dir, e.name);
    try {
      const st = fs.statSync(p);
      map.set(e.name, { size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return map;
}

function dirDelta(before, after) {
  const added = [];
  const changed = [];
  for (const [name, cur] of after) {
    const prev = before.get(name);
    if (!prev) added.push({ name, size: cur.size });
    else if (prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) changed.push({ name, size: cur.size });
  }
  return { added, changed };
}

function parseDialogText(stdout) {
  // winui.ps1 prints lines: WIN|<class>|<visible>|<text> — three delimiters; <text> may contain '|'.
  const windows = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('WIN|')) continue;
    const p1 = line.indexOf('|', 4);
    if (p1 < 0) continue;
    const p2 = line.indexOf('|', p1 + 1);
    if (p2 < 0) continue;
    windows.push({
      cls: line.slice(4, p1),
      visible: line.slice(p1 + 1, p2) === '1',
      text: line.slice(p2 + 1),
    });
  }
  const dialogs = windows.filter((w) => w.cls === '#32770' || /错误|警告|Error|Warning/i.test(w.text));
  return { windows, dialogs };
}

// ---------------------------------------------------------------------------
// .asc (CoDeSys ASCII export) parser
// ---------------------------------------------------------------------------

const ASC_OBJECT_RE = /^BEGIN_OBJECT\s+(\S+)\s*$/;
const ASC_END_RE = /^END_OBJECT\s+(\S*)\s*$/;
const POU_LANGS = ['LD', 'FBD', 'IL', 'ST', 'SFC', 'CFC'];

function parseAsc(text) {
  const lines = text.split(/\r?\n/);
  const root = { type: 'ROOT', attrs: {}, children: [], startLine: 0 };
  const stack = [root];
  const objects = [];
  let current = root;
  let bodyLines = null; // array collecting raw body while inside a POU/DUT

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    const begin = line.match(ASC_OBJECT_RE);
    if (begin) {
      const node = { type: begin[1], attrs: {}, children: [], startLine: i + 1, body: [] };
      current.children.push(node);
      objects.push(node);
      stack.push(node);
      current = node;
      if (POU_LANGS.includes(begin[1]) || begin[1] === 'TYPE' || begin[1] === 'GLOBVAR') bodyLines = node.body;
      continue;
    }
    const end = line.match(ASC_END_RE);
    if (end) {
      if (stack.length > 1) {
        stack.pop();
        current = stack[stack.length - 1];
      }
      bodyLines = null;
      continue;
    }
    // key=value attributes directly under an object
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_ ]*)=(.*)$/);
    if (kv && !bodyLines) {
      const key = kv[1].trim();
      const val = kv[2];
      if (!(key in current.attrs)) current.attrs[key] = val;
      else if (Array.isArray(current.attrs[key])) current.attrs[key].push(val);
      else current.attrs[key] = [current.attrs[key], val];
      continue;
    }
    if (bodyLines && line.length) bodyLines.push(raw);
  }
  return { root, objects };
}

function classifyAsc(objects) {
  const out = { project: {}, plcs: [], programs: [], functionBlocks: [], functions: [], types: [], globals: [], tasks: [], other: {} };
  for (const o of objects) {
    if (o.type === 'PROJECT' && !out.project.name) {
      out.project.name = o.attrs.Name || '';
      out.project.release = o.attrs.Release || '';
      out.project.version = o.attrs.Version || '';
      out.project.date = o.attrs.Date || '';
    }
    if (o.type === 'EM_PLCTYPE') out.plcs.push({ name: o.attrs.Name || '(plc type)', plcType: o.attrs.PlcType || '' });
    if (o.type === 'PROGRAM') out.programs.push(describePou(o, 'PROGRAM'));
    if (o.type === 'FUNCTION_BLOCK') out.functionBlocks.push(describePou(o, 'FUNCTION_BLOCK'));
    if (o.type === 'FUNCTION') out.functions.push(describePou(o, 'FUNCTION'));
    if (o.type === 'TYPE') out.types.push(describeType(o));
    if (o.type === 'GLOBVAR' || o.type === 'GLOBAL_VAR') out.globals.push({ name: o.attrs.Name || '', lines: o.body.length });
    if (o.type === 'TASK' || /TASK/.test(o.type)) out.tasks.push({ type: o.type, name: o.attrs.Name || '' });
    if (!['PROJECT', 'EM_PLCTYPE', 'PROGRAM', 'FUNCTION_BLOCK', 'FUNCTION', 'TYPE', 'GLOBVAR', 'GLOBAL_VAR'].includes(o.type) && !/TASK/.test(o.type)) {
      out.other[o.type] = (out.other[o.type] || 0) + 1;
    }
  }
  return out;
}

function describePou(o, kind) {
  const body = o.body.join('\n');
  const vars = { input: 0, output: 0, inout: 0, local: 0, temp: 0, global: 0 };
  const varRe = /^\s*VAR_(INPUT|OUTPUT|IN_OUT|TEMP|GLOBAL)\b/gim;
  let m;
  while ((m = varRe.exec(body))) {
    const key = m[1].toLowerCase().replace('in_out', 'inout').replace('global', 'global');
    if (key in vars) vars[key]++;
  }
  return {
    kind,
    name: o.attrs.Name || '',
    language: o.attrs.Language || o.attrs.Type || '',
    bodyLines: o.body.length,
    declarationBlocks: vars,
  };
}

function describeType(o) {
  const body = o.body.join('\n');
  const nameMatch = body.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/m);
  return {
    name: o.attrs.Name || (nameMatch ? nameMatch[1] : ''),
    isStruct: /STRUCT/.test(body),
    bodyLines: o.body.length,
  };
}

/** Extract IEC variable declarations (name : type [:= init];) from an .asc body. */
function extractVariables(text) {
  const lines = text.split(/\r?\n/);
  const decls = [];
  let section = null;
  for (const raw of lines) {
    const line = raw.trim();
    const sec = line.match(/^VAR_(INPUT|OUTPUT|IN_OUT|TEMP|GLOBAL)?\b/i);
    if (sec) { section = sec[1] ? sec[1].toUpperCase() : 'VAR'; continue; }
    if (/^END_VAR\b/i.test(line)) { section = null; continue; }
    if (!section) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:AT\s+%[A-Za-z0-9.*]+)?\s*:\s*([^:=;]+?)\s*(?::=\s*([^;]+))?;/);
    if (m) decls.push({ section, name: m[1], type: m[2].trim(), init: m[3] ? m[3].trim() : undefined });
  }
  return decls;
}

/**
 * Second .asc dialect: plain IEC 61131-3 text as used by the shipped library files
 * (Library\MLIB.ASC, SLIB.ASC, ...): TYPE ... END_TYPE, FUNCTION_BLOCK ... END_FUNCTION_BLOCK.
 */
function parseIecText(text) {
  const lines = text.split(/\r?\n/);
  const objects = [];
  const openers = [
    { re: /^\s*FUNCTION_BLOCK\s+(?:EXTENDS\s+\S+\s+)?([A-Za-z_][A-Za-z0-9_]*)/i, kind: 'FUNCTION_BLOCK', close: /^\s*END_FUNCTION_BLOCK/i },
    { re: /^\s*FUNCTION\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Za-z_][A-Za-z0-9_.]*))?/i, kind: 'FUNCTION', close: /^\s*END_FUNCTION\b/i },
    { re: /^\s*PROGRAM\s+([A-Za-z_][A-Za-z0-9_]*)/i, kind: 'PROGRAM', close: /^\s*END_PROGRAM\b/i },
    { re: /^\s*TYPE\s*$/i, kind: 'TYPE', close: /^\s*END_TYPE\b/i },
    { re: /^\s*VAR_GLOBAL\b/i, kind: 'VAR_GLOBAL', close: /^\s*END_VAR\b/i },
  ];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (current) {
      current.body.push(line);
      if (current.close.test(line)) {
        current.bodyLines = i + 1 - current.startLine;
        current.variables = extractVariables(current.body.join('\n'));
        delete current.body;
        delete current.close;
        objects.push(current);
        current = null;
      }
      continue;
    }
    for (const op of openers) {
      const m = line.match(op.re);
      if (!m) continue;
      let name = op.kind === 'TYPE' ? '' : m[1];
      current = { kind: op.kind, name, returnType: op.kind === 'FUNCTION' ? m[2] : undefined, startLine: i + 1, body: [], close: op.close };
      break;
    }
  }
  // TYPE blocks: the declared name is the first `identifier :` inside the block.
  for (const o of objects) {
    if (o.kind === 'TYPE' && !o.name) {
      const first = lines.slice(o.startLine, o.startLine + 6).join('\n').match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/m);
      o.name = first ? first[1] : '';
    }
  }
  return objects.map((o) => ({
    kind: o.kind,
    name: o.name,
    returnType: o.returnType,
    line: o.startLine,
    bodyLines: o.bodyLines,
    varCount: (o.variables || []).length,
    variables: (o.variables || []).slice(0, 200),
  }));
}

// ---------------------------------------------------------------------------
// .pro container inspector (heuristic, evidence-based)
// ---------------------------------------------------------------------------

const PRO_TABLES = ['SCOBJ_TAB', 'SCCONT_TAB', 'SCDECL_TAB', 'SCCOM_TAB', 'SCCRL_TAB', 'OBJ_TAB', 'DECL_TAB', 'NT_TAB', 'RL_TAB'];

function inspectPro(file) {
  const buf = fs.readFileSync(file);
  const tableOffsets = {};
  for (const t of PRO_TABLES) {
    const needle = Buffer.from(t, 'latin1');
    let i = buf.indexOf(needle);
    const hits = [];
    while (i >= 0 && hits.length < 32) { hits.push(i); i = buf.indexOf(needle, i + 1); }
    if (hits.length) tableOffsets[t] = hits;
  }
  const ascii = [];
  const seen = new Set();
  const re = /[\x20-\x7E]{6,}/g;
  const text = buf.toString('latin1');
  let m;
  while ((m = re.exec(text)) && ascii.length < 400) {
    const s = m[0];
    if (!seen.has(s)) { seen.add(s); ascii.push(s); }
  }
  const unicode = [];
  const wide = buf.toString('utf16le');
  const wre = /[\x20-\x7E]{6,}/g;
  const seenW = new Set();
  while ((m = wre.exec(wide)) && unicode.length < 200) {
    const s = m[0];
    if (!seenW.has(s)) { seenW.add(s); unicode.push(s); }
  }
  // Build path / version metadata is embedded verbatim by the container writer.
  const meta = ascii.filter((s) => /\.pro!|_Trunk_|Makdeb|Version|\\bin\\/i.test(s)).slice(0, 40);
  return {
    file,
    size: buf.length,
    sizeBlocks64k: +(buf.length / 65536).toFixed(3),
    headerHex: buf.subarray(0, 16).toString('hex'),
    isZip: buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04])) === 0,
    tables: tableOffsets,
    metadataStrings: meta,
    asciiStrings: ascii,
    unicodeStrings: unicode,
    note: 'Heuristic container scan: table name offsets and embedded strings only; record-level schema not decoded.',
  };
}

// ---------------------------------------------------------------------------
// Environment doctor
// ---------------------------------------------------------------------------

async function doctorInstall(install) {
  const checks = [];
  const add = (id, ok, detail, remediation) => checks.push({ id, ok, detail, remediation });

  add('install', !!install, install ? install.root : 'FPWIN Pro installation not found', 'Set FPWIN_ROOT to the installation directory (the one containing Mak\\fpwinpro.exe).');
  if (!install) return { checks };

  for (const sub of ['Mak', 'Library', 'DbCon.mak']) {
    const p = path.join(install.root, sub);
    add('layout:' + sub, fs.existsSync(p), p, 'Reinstall Control FPWIN Pro 7; the IDE resolves Library/ and DbCon.mak/ relative to the parent of Mak\\.');
  }

  const exe = peSummary(install.exe);
  add('exe:pe32', exe ? exe.bits === 32 : false, exe ? `${exe.format} ${exe.machine}` : 'unreadable', 'FPWIN Pro 7 is a 32-bit application; a 64-bit loader cannot host its DLLs.');

  // MEWNET online stack: delay-loaded by mew_lib.dll. A failed DllMain silently aborts the IDE
  // (observed as an unhandled 0xC06D007E delay-load exception plus a memory dump).
  const mewDirs = [
    install.makDir,
    'C:\\Program Files (x86)\\PxMEWNET',
    'C:\\Program Files\\PxMEWNET',
  ];
  const mewDll = mewDirs.map((d) => path.join(d, 'PxMewUserIF.dll')).find((p) => fs.existsSync(p));
  add('mewnet:PxMewUserIF.dll', !!mewDll, mewDll || 'PxMewUserIF.dll not found', 'Install the Panasonic PxMEWNET runtime or add its directory to PATH.');

  let probe = null;
  if (mewDll) {
    const r = await probe32Dll(mewDll);
    const code = r.stdout.match(/RESULT\|(\d+)/);
    const err = code ? Number(code[1]) : null;
    probe = { dll: mewDll, win32Error: err, raw: r.stdout || r.stderr };
    add('mewnet:init', err === 0,
      err === 0 ? 'LoadLibrary succeeded in a 32-bit host' : `LoadLibrary failed (Win32 error ${err}) — DllMain could not initialise`,
      err === 0
        ? null
        : 'The IDE raises 0xC06D007E (delay-load failure) and closes when this DLL cannot initialise. Start/reinstall the PxMEWNET runtime (or run as a user that can write its install folder).');
  }

  add('project:write', true, 'writability is checked per-project by the calling tool', null);
  return { checks, probe, allOk: checks.every((c) => c.ok) };
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function toolInfo() {
  const install = findInstall();
  if (!install) return { found: false, hint: 'Set FPWIN_ROOT to the Control FPWIN Pro 7 installation directory.' };
  const version = readRegistry('HKLM\\SOFTWARE\\WOW6432Node\\Panasonic-ID SUNX Control\\Control FPWIN Pro 7')
    .split(/\r?\n/).filter(Boolean).slice(0, 12);
  return {
    found: true,
    root: install.root,
    exe: install.exe,
    exePe: peSummary(install.exe),
    helperDlls: {
      sc_app: fs.existsSync(path.join(install.makDir, 'sc_app.dll')),
      on_serv: fs.existsSync(path.join(install.makDir, 'on_serv.dll')),
      fp2asc: fs.existsSync(path.join(install.makDir, 'fp2asc.dll')),
    },
    libraries: fs.existsSync(path.join(install.root, 'Library')),
    samples: fs.existsSync(path.join(install.root, 'Samples')),
    helpChm: fs.existsSync(path.join(install.makDir, 'Res_CN', 'FPWINPro.chm')),
    registryLines: version,
    cli: {
      verified: [
        '<exe> <project.pro>  (GUI open)',
        '<exe> create_snapshot_from_file_project <project.pro>  (convert / write .pro, .log, .ini)',
        '<exe> /batch "<commands>"  (batch command parser; syntax errors reported as dialogs)',
      ],
      switchLiteralsFoundInBinary: ['checkonly', 'nologo', 'autorecover', 'create_snapshot_from_file_project', 'create_snapshot_from_plc_project'],
    },
    formats: {
      '.pro': 'FPWIN Pro project container (SCOBJ_TAB/SCCONT_TAB/SCDECL_TAB/SCCOM_TAB/SCCRL_TAB block tables)',
      '.asc': 'CoDeSys ASCII export: BEGIN_OBJECT <TYPE> ... END_OBJECT, Name=/Release=/Version= attributes',
      '.pce/.pcd/.fpx': 'registered FPWIN Pro file types (packed export / PLC transfer)',
    },
  };
}

async function toolDoctor() {
  const install = findInstall();
  if (!install) return { found: false, hint: 'Set FPWIN_ROOT to the Control FPWIN Pro 7 installation directory.' };
  return { found: true, root: install.root, ...(await doctorInstall(install)) };
}

/** Decode a text file honouring a UTF-16LE / UTF-8 BOM; FPWIN Pro exports are mixed ANSI and UTF-16. */
function readTextAbsolut(abs) {
  const buf = fs.readFileSync(abs);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { encoding: 'utf16le', text: buf.toString('utf16le', 2) };
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { encoding: 'utf8-bom', text: buf.toString('utf8', 3) };
  return { encoding: 'latin1', text: buf.toString('latin1') };
}

async function toolAscParse({ file, includeVariables = false, maxObjects = 2000 }) {
  const abs = checkInputPath(file);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  const { encoding, text } = readTextAbsolut(abs);
  const hasObjectBlocks = /^BEGIN_OBJECT\s/m.test(text);
  const { objects } = hasObjectBlocks ? parseAsc(text) : { objects: [] };
  const summary = classifyAsc(objects);
  const iecObjects = parseIecText(text);
  const result = {
    file: abs,
    bytes: fs.statSync(abs).size,
    sha256: safety.sha256(fs.readFileSync(abs)),
    encoding,
    dialect: hasObjectBlocks ? (iecObjects.length ? 'mixed (project export + IEC text)' : 'project export (BEGIN_OBJECT)') : 'IEC text (library / POU source)',
    objectTypes: objects.reduce((acc, o) => { acc[o.type] = (acc[o.type] || 0) + 1; return acc; }, {}),
    project: summary.project,
    plcTypes: summary.plcs.slice(0, 32),
    programs: summary.programs,
    functionBlocks: summary.functionBlocks,
    functions: summary.functions,
    types: summary.types,
    globals: summary.globals,
    tasks: summary.tasks,
    iecObjectCounts: iecObjects.reduce((acc, o) => { acc[o.kind] = (acc[o.kind] || 0) + 1; return acc; }, {}),
    iecObjects: iecObjects.slice(0, maxObjects),
    countedTotals: {
      objects: objects.length,
      iecObjects: iecObjects.length,
      programs: summary.programs.length,
      functionBlocks: summary.functionBlocks.length,
      functions: summary.functions.length,
      types: summary.types.length,
    },
    otherObjectTypes: summary.other,
  };
  if (includeVariables) result.variables = extractVariables(text).slice(0, 5000);
  return truncateJson(result, maxObjects);
}

async function toolProInspect({ file, maxStrings = 150 }) {
  const abs = checkInputPath(file);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  const sha256 = safety.sha256(fs.readFileSync(abs));
  const info = inspectPro(abs);
  info.sha256 = sha256;
  info.asciiStrings = info.asciiStrings.slice(0, maxStrings);
  info.unicodeStrings = info.unicodeStrings.slice(0, Math.min(maxStrings, 100));
  return info;
}

async function toolProParse({ file, tree = true, includeFolders = false, includeLanguage = true, includeSource = false, includeDeclarations = false, includeDuts = true, includeGlobalVariables = true, includeTasks = true, includeSfc = true, maxSourceChars = 4000, maxObjects = 2000, offset = 0 }) {
  const abs = checkInputPath(file);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer');
  if (!Number.isInteger(maxObjects) || maxObjects < 1) throw new Error('maxObjects must be a positive integer');
  const buf = fs.readFileSync(abs);
  const project = parseProject(buf, { file: abs });
  const contents = (includeLanguage || includeSource || includeDeclarations || includeDuts || includeGlobalVariables || includeTasks || includeSfc)
    ? extractContents(buf, project)
    : null;
  const sfc = contents ? sfcCharts(project, contents) : [];
  const rows = tree
    ? walk(project)
    : project.objects.map((o) => ({
      depth: 0, id: o.id, parent: o.parent, type: o.type, typeName: o.typeName, name: o.name, offset: o.offset,
    }));
  const filtered = includeFolders ? rows : rows.filter((r) => !r.typeName.startsWith('folder:'));
  const pouRows = pous(project).map((o) => ({
    name: o.name,
    type: o.type,
    typeName: o.typeName,
    language: contents ? (pouLanguage(project, contents, o).language || null) : null,
    id: o.id,
    parent: o.parent,
    offset: o.offset,
  }));
  // P0-4: every list is pageable with the same offset/limit; counts stay global.
  const pages = {};
  const page = (name, arr) => {
    const slice = arr.slice(offset, offset + maxObjects);
    pages[name] = {
      total: arr.length,
      returned: slice.length,
      next_offset: offset + slice.length < arr.length ? offset + slice.length : null,
    };
    return slice;
  };
  const result = {
    file: abs,
    sha256: safety.sha256(buf),
    size: project.size,
    usedLength: project.usedLength,
    header: project.header,
    counts: {
      records: project.records.length,
      objects: project.objects.length,
      roots: project.roots.length,
      pous: pouRows.length,
      duts: duts(project).length,
      globalVariables: contents ? globalVariables(project, contents).variables.length : 0,
      tasks: contents ? tasks(project, contents).length : 0,
      sfcCharts: sfc.length,
      sfcElements: sfc.reduce((n, c) => n + c.elements.length, 0),
      recoveredByScan: project.records.filter((r) => r.recoveredByScan).length,
    },
    layout: {
      container: 'pro-sc-frame',
      pageAligned: project.size % 0x800 === 0,
      usedLength: project.usedLength,
      write_preflight: writePreflight(buf),
    },
    pagination: { offset, limit: maxObjects, lists: pages },
    pous: page('pous', pouRows),
    tree: page('tree', filtered).map((r) => '  '.repeat(r.depth) + r.name + ' [' + r.typeName + ']'),
    warnings: project.warnings,
  };
  if (includeDuts && contents) {
    result.duts = page('duts', duts(project)).map((d) => ({
      name: d.name,
      id: d.id,
      typeName: d.typeName,
      fields: dutDeclarations(project, contents, d).fields.map((f) => ({
        name: f.name,
        type: f.typeName,
        initialValue: f.initialValue || null,
        comment: f.comment || null,
        typeRef: f.typeRef,
      })),
    }));
  }
  if (includeTasks && contents) {
    result.tasks = page('tasks', tasks(project, contents)).map((t) => ({
      name: t.name,
      single: t.single,
      interval: t.interval,
      priority: t.priority,
      programs: t.programs,
      programIds: t.programIds,
      id: t.id,
    }));
  }
  if (includeSfc) {
    result.sfc = page('sfc', sfc).map((c) => ({
      pou: c.pou,
      section: c.section,
      counts: c.counts,
      elements: c.elements.map((e) => {
        const row = {
          sequence: e.sequence, kind: e.kind, kindName: e.kindName, name: e.name,
          prevId: e.prevId === undefined ? null : e.prevId,
          nextId: e.nextId === undefined ? null : e.nextId,
          wiring: e.wiring || { in: [], out: [] },
        };
        if (e.kind === 2 || e.kind === 6) {
          row.actionCount = e.actionCount;
          row.actionText = e.actionText || '';
          row.actions = (e.actions || []).map((a) => ({
            name: a.name,
            qualifier: a.qualifier || null,
            sectionName: a.sectionName || null,
            hasBody: !!a.body,
            bodyLength: a.body ? a.body.length : 0,
          }));
        } else if (e.kind === 8) {
          row.from = e.from || [];
          row.to = e.to || [];
          row.hasBody = !!e.hasBody;
          row.language = e.language || null;
          row.sectionName = e.sectionName || null;
          row.bodyLength = e.body ? e.body.length : 0;
        } else if (e.kind === 11) {
          row.entries = e.entries || [];
        } else if (e.kind === 12) {
          row.ends = e.ends || [];
        }
        return row;
      }),
    }));
  }
  if (includeGlobalVariables && contents) {
    const glob = globalVariables(project, contents);
    result.globalVariables = page('globalVariables', glob.variables).map((v) => ({
      list: v.list,
      scope: v.scope,
      name: v.name,
      type: v.typeName,
      initialValue: v.initialValue || null,
      address: v.address || null,
      comment: v.comment || null,
    }));
  }
  if (includeSource || includeDeclarations) {
    if (includeSource) {
      result.sources = page('sources', pous(project)).map((p) => {
        const src = pouSource(project, contents, p);
        if (!src.text) return { name: p.name, typeName: p.typeName, length: 0, text: null, note: 'no text body (SFC chart / binary body)' };
        return {
          name: p.name,
          typeName: p.typeName,
          length: src.text.length,
          truncated: src.text.length > maxSourceChars,
          text: src.text.length > maxSourceChars ? src.text.slice(0, maxSourceChars) : src.text,
        };
      });
    }
    if (includeDeclarations) {
      result.declarations = page('declarations', pous(project)).map((p) => ({
        pou: p.name,
        typeName: p.typeName,
        variables: pouDeclarations(project, contents, p).variables.map((v) => ({
          scope: v.scope,
          name: v.name,
          type: v.typeName,
          initialValue: v.initialValue || null,
          comment: v.comment || null,
        })),
      }));
    }
  }
  return result;
}

async function toolOpenProject({ file, autoConfirm = true, waitMs = 8000 }) {
  const install = findInstall();
  if (!install) throw new Error('FPWIN Pro installation not found (set FPWIN_ROOT).');
  const abs = checkInputPath(file);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  const before = dirSnapshot(path.dirname(abs));
  const child = launch(install.exe, [abs], install.makDir);
  await sleep(waitMs);
  const wins = parseDialogText((await listWindows(child.pid)).stdout);
  const actions = [];
  if (autoConfirm) {
    for (const d of wins.dialogs) {
      if (/转换|Convert|确实要|Do you really/i.test(d.text)) {
        const r = await clickDialogButton(child.pid, '是(&Y)');
        actions.push({ dialog: d.text.slice(0, 200), clicked: '是(&Y)', result: r.stdout, error: r.stderr });
        await sleep(4000);
      }
    }
  }
  const after = dirSnapshot(path.dirname(abs));
  const wins2 = parseDialogText((await listWindows(child.pid)).stdout);
  return {
    pid: child.pid,
    exe: install.exe,
    opened: abs,
    autoConfirm,
    actions,
    windows: wins2.windows.slice(0, 40),
    dialogs: wins2.dialogs.slice(0, 10),
    fileDelta: dirDelta(before, after),
    note: 'The IDE stays running; close it with the returned pid when finished.',
  };
}

async function toolSnapshot({ file, outputDir, timeoutMs = 90000, autoConfirm = true }) {
  const install = findInstall();
  if (!install) throw new Error('FPWIN Pro installation not found (set FPWIN_ROOT).');
  const abs = checkInputPath(file);
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  const workDir = checkOutputPath(outputDir || path.join(path.dirname(abs), 'fpwin-snapshot-' + Date.now()), 'outputDir');
  fs.mkdirSync(workDir, { recursive: true });
  const target = path.join(workDir, path.basename(abs));
  fs.copyFileSync(abs, target); // never mutate the caller's project

  const before = dirSnapshot(workDir);
  const started = Date.now();
  const child = launch(install.exe, ['create_snapshot_from_file_project', target], install.makDir);
  let exited = false;
  let exitCode = null;
  let completedByOutputs = false;
  let firstOutputAt = null;
  const dialogsSeen = [];
  while (Date.now() - started < timeoutMs) {
    await sleep(1500);
    const wins = parseDialogText((await listWindows(child.pid)).stdout);
    for (const d of wins.dialogs) {
      const key = d.text.slice(0, 120);
      if (!dialogsSeen.some((x) => x.text === key)) dialogsSeen.push(d);
    }
    if (autoConfirm && wins.dialogs.length) {
      // Conversion prompt uses 是(&Y)/否(&N); generic warnings use 确定.
      let r = await clickDialogButton(child.pid, '是');
      if (/NOBUTTON/.test(r.stdout)) r = await clickDialogButton(child.pid, '确定');
    }
    const deltaNow = dirDelta(before, dirSnapshot(workDir));
    if (deltaNow.added.length && firstOutputAt === null) firstOutputAt = Date.now();
    if (firstOutputAt !== null && Date.now() - firstOutputAt > 3000) { completedByOutputs = true; break; }
    if (child.exitCode !== null || child.signalCode !== null) { exited = true; exitCode = child.exitCode; break; }
  }
  if (!exited) { killTree(child); }
  const after = dirSnapshot(workDir);
  const delta = dirDelta(before, after);
  return {
    mode: 'create_snapshot_from_file_project',
    input: abs,
    workCopy: target,
    workDir,
    exited,
    completedByOutputs,
    exitCode,
    elapsedMs: Date.now() - started,
    dialogs: dialogsSeen.slice(0, 10),
    outputs: delta,
    note: 'Verified headless path: the IDE converts the project copy and writes <name>.pro / <name>.log / <name>.ini next to it.',
  };
}

async function toolBatch({ commands, projectFile, timeoutMs = 90000, autoConfirm = false }) {
  const install = findInstall();
  if (!install) throw new Error('FPWIN Pro installation not found (set FPWIN_ROOT).');
  if (!commands || !commands.trim()) throw new Error('commands must be a non-empty batch command string');
  const args = [];
  if (projectFile) {
    const abs = checkInputPath(projectFile, 'projectFile');
    if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
    args.push(abs);
  }
  args.push('/batch', commands);
  const started = Date.now();
  const child = launch(install.exe, args, install.makDir);
  const dialogs = [];
  let exited = false;
  let exitCode = null;
  while (Date.now() - started < timeoutMs) {
    await sleep(1200);
    const wins = parseDialogText((await listWindows(child.pid)).stdout);
    for (const d of wins.dialogs) {
      const key = d.text;
      if (!dialogs.some((x) => x.text === key)) dialogs.push(d);
    }
    if (autoConfirm && wins.dialogs.length) await clickDialogButton(child.pid, '确定');
    if (child.exitCode !== null || child.signalCode !== null) { exited = true; exitCode = child.exitCode; break; }
  }
  if (!exited) killTree(child);
  const syntaxErrors = dialogs.filter((d) => /Syntax error|语法/i.test(d.text)).map((d) => d.text);
  return {
    argv: [install.exe, ...args],
    exited,
    exitCode,
    elapsedMs: Date.now() - started,
    dialogs: dialogs.slice(0, 10),
    syntaxErrors,
    verdict: syntaxErrors.length
      ? 'rejected: the batch parser reports a syntax error (the OS-level dialog text above is authoritative)'
      : exited ? 'completed' : 'still running when the timeout expired (killed)',
    note: 'This build parses /batch <text> as inline batch commands; the accepted grammar is not documented in the shipped help. Use the dialog text as the oracle while iterating.',
  };
}

async function toolWindows({ pid, clickButton }) {
  if (!pid) throw new Error('pid is required');
  if (clickButton) {
    const r = await clickDialogButton(pid, clickButton);
    return { pid, clicked: clickButton, stdout: r.stdout, stderr: r.stderr };
  }
  const r = await listWindows(pid);
  return { pid, ...parseDialogText(r.stdout) };
}

function truncateJson(obj, maxArray) {
  const clone = Array.isArray(obj) ? obj.slice(0, maxArray) : obj;
  if (Array.isArray(clone)) return clone;
  for (const k of Object.keys(clone)) if (Array.isArray(clone[k]) && clone[k].length > maxArray) clone[k] = clone[k].slice(0, maxArray);
  return clone;
}


// ---------------------------------------------------------------------------
// PLC online access (MEWTOCOL-COM over TCP/UDP) - lib/mewtocol.js
// ---------------------------------------------------------------------------

const { createClient: createMewtocolClient } = require('./lib/mewtocol');

const PLC_AREAS = new Set(['DT', 'SD', 'R', 'X', 'Y']);

/** Connection properties shared by every fpwin_plc_* tool. */
const PLC_LINK_PROPS = {
  transport: { type: 'string', enum: ['tcp', 'udp', 'serial'], description: 'tcp|udp (Ethernet/SCU) or serial (COM port)' },
  host: { type: 'string', description: 'PLC IP/hostname (tcp/udp)' },
  port: { type: 'number', description: 'TCP/UDP port (default 5007)' },
  com: { type: 'string', description: 'COM port for the serial transport, e.g. "COM6"' },
  baud: { type: 'number', description: 'serial baud (default 115200; the FP-XH USB port is fixed at 115200)' },
  parity: { type: 'string', enum: ['none', 'odd', 'even', 'mark', 'space'], description: 'serial parity (default none)' },
  dataBits: { type: 'number', description: 'serial data bits 5..8 (default 8)' },
  stopBits: { type: 'string', enum: ['one', 'two', 'onepointfive'], description: 'serial stop bits (default one)' },
  station: { type: 'number', description: 'station number 1..99 (default 1)' },
  timeoutMs: { type: 'number', description: 'per-request timeout (default 2000)' },
};

function plcClientFrom(args) {
  const a = args || {};
  const com = a.com || a.serial || (a.transport === 'serial' ? a.port : null);
  if (a.transport === 'serial' || (a.com || a.serial)) {
    if (!com) throw new Error('serial transport needs com, e.g. "COM6"');
    return createMewtocolClient({
      transport: 'serial',
      com: String(com),
      baud: a.baud === undefined ? 115200 : a.baud,
      parity: a.parity === undefined ? 'none' : a.parity,
      dataBits: a.dataBits === undefined ? 8 : a.dataBits,
      stopBits: a.stopBits === undefined ? 'one' : a.stopBits,
      station: a.station === undefined ? 1 : a.station,
      timeoutMs: a.timeoutMs === undefined ? 2000 : a.timeoutMs,
    });
  }
  if (!a.host) throw new Error('host is required (the PLC IP/hostname), or com for the serial transport');
  return createMewtocolClient({
    host: a.host,
    port: a.port === undefined ? 5007 : a.port,
    transport: a.transport === undefined ? 'tcp' : a.transport,
    station: a.station === undefined ? 1 : a.station,
    timeoutMs: a.timeoutMs === undefined ? 2000 : a.timeoutMs,
  });
}

function plcPoint(p) {
  const area = String((p && p.area) || 'DT').toUpperCase();
  if (!PLC_AREAS.has(area)) throw new Error('unsupported area: ' + area + ' (DT|SD|R|X|Y)');
  const address = Number(p.address === undefined ? p.start : p.address);
  const count = Number(p.count === undefined ? 1 : p.count);
  if (!Number.isInteger(address) || address < 0) throw new Error('invalid address for ' + area);
  if (!Number.isInteger(count) || count < 1 || count > 64) throw new Error('count must be 1..64');
  return { area, address, count };
}

async function plcReadPoints(client, points) {
  const out = [];
  for (const p of points) {
    const q = plcPoint(p);
    let values;
    if (q.area === 'DT') values = await client.readDT(q.address, q.count);
    else if (q.area === 'SD') values = await client.readSD(q.address, q.count);
    else if (q.area === 'R') values = await client.readR(q.address, q.count);
    else if (q.area === 'X') values = await client.readX(q.address, q.count);
    else values = await client.readY(q.address, q.count);
    out.push({ area: q.area, address: q.address, count: q.count, values });
  }
  return out;
}

async function withPlc(args, fn) {
  const started = Date.now();
  const client = plcClientFrom(args);
  try {
    await client.open();
    const result = await fn(client);
    const link = client.com
      ? { transport: 'serial', com: client.com, serial: client.serialSettings }
      : { transport: client.transport, host: client.host, port: client.port };
    return { ok: true, ...link, station: client.station, elapsedMs: Date.now() - started, ...result };
  } finally {
    client.close();
  }
}

function psJson(command) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', command + ' | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true });
  const txt = (r.stdout || '').trim();
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return txt; }
}

/**
 * Discover how a PLC could be reached: local serial ports (the FP-XH USB cable
 * shows up as "PIDSX PLC USB-COM (COMn)"), and whether a host answers MEWTOCOL
 * RT over TCP or UDP. Real joint debugging starts here.
 */
async function toolPlcProbe(args = {}) {
  const serialPorts = psJson('@([System.IO.Ports.SerialPort]::GetPortNames())') || [];
  const panasonic = psJson("Get-PnpDevice -PresentOnly -Class Ports | Where-Object { $_.FriendlyName -match 'PIDSX|Panasonic|PLC' } | Select-Object -ExpandProperty FriendlyName") || [];
  const result = {
    serialPorts: [...new Set((Array.isArray(serialPorts) ? serialPorts : [serialPorts]).filter(Boolean))],
    panasonicUsb: Array.isArray(panasonic) ? panasonic : [panasonic].filter(Boolean),
    tcp: null,
    udp: null,
  };
  if (args.host) {
    for (const transport of ['tcp', 'udp']) {
      try {
        const client = createMewtocolClient({ host: args.host, port: args.port === undefined ? 5007 : args.port, transport, station: args.station === undefined ? 1 : args.station, timeoutMs: args.timeoutMs === undefined ? 1500 : args.timeoutMs });
        try {
          await client.open();
          const s = await client.readStatus();
          result[transport] = { ok: true, runMode: s.runMode, cpuType: s.cpuType, errorFlag: s.errorFlag };
        } finally { client.close(); }
      } catch (e) {
        result[transport] = { ok: false, error: e.code || 'ERROR', message: e.message };
      }
    }
  }
  result.ready = result.tcp && result.tcp.ok ? 'tcp' : (result.udp && result.udp.ok ? 'udp' : null);
  if (args.com) {
    const started = Date.now();
    let client = null;
    try {
      client = createMewtocolClient({
        transport: 'serial',
        com: args.com,
        baud: args.baud === undefined ? 115200 : args.baud,
        parity: args.parity === undefined ? 'none' : args.parity,
        dataBits: args.dataBits === undefined ? 8 : args.dataBits,
        stopBits: args.stopBits === undefined ? 'one' : args.stopBits,
        station: args.station === undefined ? 1 : args.station,
        timeoutMs: args.timeoutMs === undefined ? 1500 : args.timeoutMs,
      });
      await client.open();
      const s = await client.readStatus();
      result.serial = { ok: true, com: args.com, runMode: s.runMode, cpuType: s.cpuType, errorFlag: s.errorFlag, elapsedMs: Date.now() - started };
    } catch (e) {
      result.serial = { ok: false, com: args.com, error: e.code || 'ERROR', message: e.message, elapsedMs: Date.now() - started };
    } finally {
      if (client) client.close();
    }
    if (result.serial.ok) result.ready = 'serial';
  }
  result.nextSteps = [];
  if (result.ready === 'serial') {
    result.nextSteps.push('PLC answers MEWTOCOL over ' + result.serial.com + '; run fpwin_plc_read / fpwin_plc_write with transport=serial, com=' + result.serial.com + '.');
  } else if (result.ready) {
    result.nextSteps.push('PLC answers MEWTOCOL over ' + result.ready.toUpperCase() + '; run fpwin_plc_read / fpwin_plc_write with host=' + args.host + '.');
  } else {
    if (result.panasonicUsb.length) {
      const usbCom = result.panasonicUsb.map((n) => (String(n).match(/COM\d+/i) || [])[0]).filter(Boolean)[0];
      result.nextSteps.push(
        'Panasonic USB-COM adapter is present (' + result.panasonicUsb.join(', ') + '); pass com="' + (usbCom || 'COM6') + '" to try it over the serial transport.'
      );
      result.nextSteps.push(
        'Note: the FP-XH USB (Mini-B) port is a programming/tool port - the FP-XH communication manual port table covers COM0..COM4 only, so it does not answer MEWTOCOL. Use RS232C COM0 (USB-RS232 adapter) or Ethernet for online access.'
      );
    } else {
      result.nextSteps.push('No Panasonic USB-COM adapter and no MEWTOCOL answer. Plug the FP-XH USB cable (shows up as "PIDSX PLC USB-COM (COMn)") or give the PLC Ethernet IP.');
    }
    result.nextSteps.push('If the COM port opens but stays silent: the PLC port is not in a MEWTOCOL mode (FP-XH: system register COM mode = computer link, station/baud must match), or another program holds the port.');
    result.nextSteps.push('Offline check: node test/mewtocol.test.js (byte-accurate mock tests) or node tools/plc.js mock.');
  }
  return result;
}

async function toolPlcStatus(args) {
  return withPlc(args, async (c) => {
    const s = await c.readStatus();
    return { status: s };
  });
}

async function toolPlcRead(args) {
  const points = Array.isArray(args.points) ? args.points : [];
  if (!points.length) throw new Error('points must be a non-empty array of {area,address,count}');
  if (points.length > 64) throw new Error('at most 64 points per call');
  return withPlc(args, async (c) => ({ values: await plcReadPoints(c, points) }));
}

async function toolPlcWrite(args) {
  const writes = Array.isArray(args.writes) ? args.writes : [];
  if (!writes.length) throw new Error('writes must be a non-empty array of {area,address,values}');
  if (writes.length > 64) throw new Error('at most 64 writes per call');
  return withPlc(args, async (c) => {
    const done = [];
    for (const w of writes) {
      const area = String(w.area || 'DT').toUpperCase();
      if (!PLC_AREAS.has(area)) throw new Error('unsupported area: ' + area);
      const address = Number(w.address);
      const values = Array.isArray(w.values) ? w.values : [w.value];
      if (!Number.isInteger(address) || address < 0) throw new Error('invalid address');
      if (values.length < 1 || values.length > 64) throw new Error('values must be 1..64 items');
      if (area === 'DT') await c.writeDT(address, values.map(Number));
      else if (area === 'SD') await c.writeSD(address, values.map(Number));
      else if (area === 'R') await c.writeR(address, values.map((v) => (v ? 1 : 0)));
      else if (area === 'X') await c.writeX(address, values.map((v) => (v ? 1 : 0)));
      else await c.writeY(address, values.map((v) => (v ? 1 : 0)));
      done.push({ area, address, values: values.length });
    }
    return { written: done };
  });
}

async function toolPlcMonitor(args) {
  const points = Array.isArray(args.points) ? args.points : [];
  if (!points.length) throw new Error('points must be a non-empty array of {area,address,count}');
  const samples = Number(args.samples === undefined ? 5 : args.samples);
  const intervalMs = Number(args.intervalMs === undefined ? 1000 : args.intervalMs);
  if (!Number.isInteger(samples) || samples < 1 || samples > 60) throw new Error('samples must be 1..60');
  if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 60000) throw new Error('intervalMs must be 100..60000');
  return withPlc(args, async (c) => {
    const rows = [];
    for (let i = 0; i < samples; i++) {
      const values = await plcReadPoints(c, points);
      rows.push({ index: i, t: new Date().toISOString(), values });
      if (i + 1 < samples) await new Promise((r) => setTimeout(r, intervalMs));
    }
    return { samples: rows };
  });
}

// ---------------------------------------------------------------------------
// Project variables: IDE-driven CSV export/import (lib/ide.js + lib/variablecsv.js)
// ---------------------------------------------------------------------------

const ide = require('./lib/ide');
const variablecsv = require('./lib/variablecsv');

function projVariables(file) {
  const buf = fs.readFileSync(file);
  const project = parseProject(buf, { file });
  const contents = extractContents(buf, project);
  const glob = globalVariables(project, contents);
  const map = new Map();
  for (const v of glob.variables) {
    map.set(v.name, { name: v.name, scope: v.scope, type: v.typeName, address: v.address || null, initial: v.initialValue || null, comment: v.comment || null });
  }
  return map;
}

function variableDiff(before, after) {
  const added = [];
  const removed = [];
  const changed = [];
  for (const [name, v] of after) if (!before.has(name)) added.push(v);
  for (const [name, v] of before) if (!after.has(name)) removed.push(v);
  for (const [name, v] of after) {
    const b = before.get(name);
    if (!b) continue;
    const fields = {};
    for (const k of ['scope', 'type', 'address', 'initial', 'comment']) {
      if (String(b[k]) !== String(v[k])) fields[k] = { from: b[k], to: v[k] };
    }
    if (Object.keys(fields).length) changed.push({ name, fields });
  }
  return { added, removed, changed };
}

async function toolVariablesExport({ project, out, scope }) {
  const abs = checkInputPath(project, 'project');
  if (!fs.existsSync(abs)) throw new Error('project not found: ' + abs);
  if (!out) throw new Error('out (CSV path) is required');
  const outAbs = checkOutputPath(out, 'out');
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  ide.closeProject(); ide.closeApp();
  const before = projVariables(abs);
  const sha256 = safety.sha256(fs.readFileSync(abs));
  const r = ide.exportVariables(abs, outAbs, { scope });
  return { ok: true, project: abs, project_sha256: sha256, file: outAbs, scope: r.scope, bytes: r.bytes, variables: before.size, note: 'CSV is UTF-16LE with BOM; edit values, then call fpwin_variables_import' };
}

async function toolVariablesImport({ project, csv, scope, patchOps, expected_sha256 }) {
  const abs = checkInputPath(project, 'project');
  if (!fs.existsSync(abs)) throw new Error('project not found: ' + abs);
  if (!csv) throw new Error('csv is required');
  let csvAbs = checkInputPath(csv, 'csv');
  if (!fs.existsSync(csvAbs)) throw new Error('csv not found: ' + csvAbs);
  ide.closeProject(); ide.closeApp();
  const shaBefore = safety.sha256(fs.readFileSync(abs));
  if (expected_sha256 && expected_sha256 !== shaBefore) {
    throw new Error(`project changed since read: expected_sha256=${expected_sha256}, actual=${shaBefore}`);
  }
  const backup = abs + '.bak-' + Date.now();
  fs.copyFileSync(abs, backup);
  const before = projVariables(abs);
  let applied = null;
  if (Array.isArray(patchOps) && patchOps.length) {
    const doc = variablecsv.read(csvAbs);
    applied = variablecsv.patch(doc, patchOps);
    variablecsv.write(csvAbs, applied.doc);
  }
  const r = ide.importVariables(abs, csvAbs, { scope });
  ide.save && ide.save();
  const after = projVariables(abs);
  const shaAfter = safety.sha256(fs.readFileSync(abs));
  const diff = variableDiff(before, after);
  return {
    ok: true,
    project: abs,
    project_sha256: shaAfter,
    csv: csvAbs,
    backup,
    patchOps: applied ? applied.changes : null,
    dialogs: r.log,
    remainingDialogs: r.remainingDialogs,
    before: { globals: before.size, sha256: shaBefore },
    after: { globals: after.size, sha256: shaAfter },
    diff,
  };
}

async function toolVariablesApply({ project, ops, scope, expected_sha256 }) {
  const abs = checkInputPath(project, 'project');
  if (!fs.existsSync(abs)) throw new Error('project not found: ' + abs);
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops must be a non-empty array');
  const tmp = path.join(os.tmpdir(), 'fpwin-vars-' + Date.now() + '.csv');
  ide.closeProject(); ide.closeApp();
  const shaBefore = safety.sha256(fs.readFileSync(abs));
  if (expected_sha256 && expected_sha256 !== shaBefore) {
    throw new Error(`project changed since read: expected_sha256=${expected_sha256}, actual=${shaBefore}`);
  }
  const backup = abs + '.bak-' + Date.now();
  // The IDE can keep the .pro open for a moment after closing (EBUSY). Wait for
  // the lock to go away; only if it never does, close the process and retry.
  let copied = false;
  for (let i = 0; i < 20 && !copied; i++) {
    try {
      fs.copyFileSync(abs, backup);
      copied = true;
    } catch (e) {
      if (e.code !== 'EBUSY' && e.code !== 'EPERM') throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      if (i === 9) {
        try {
          spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Process fpwinpro -ErrorAction SilentlyContinue | Stop-Process -Force'], { windowsHide: true, timeout: 20000 });
        } catch (e2) { /* ignore */ }
      }
    }
  }
  if (!copied) throw new Error('project file stayed locked by FPWIN: ' + abs);
  const before = projVariables(abs);
  // 1) export current variables through the IDE's own exporter
  ide.exportVariables(abs, tmp, { scope });
  // 2) patch the CSV text (UTF-16 aware)
  const doc = variablecsv.read(tmp);
  const applied = variablecsv.patch(doc, ops);
  variablecsv.write(tmp, applied.doc);
  // 3) import it back through the IDE's own importer, then save
  const newVars = ops.filter((o) => o.op === 'add').map((o) => o.name);
  const imp = ide.importVariables(abs, tmp, { scope, selectRows: newVars });
  const after = projVariables(abs);
  const shaAfter = safety.sha256(fs.readFileSync(abs));
  try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  // Only set() is verified end to end. The IDE importer maps CSV rows onto
  // variables that already exist; a row for a new variable needs 选定>> in the
  // mapper (a foreground UI step), and appending the record with lib/prowrite is
  // NOT enough either: measured 2026-12-10, FPWIN re-exported the project without
  // the appended variable. The importer also never deletes variables.
  const warnings = [];
  for (const op of ops) {
    if (op.op === 'add' && !after.has(op.name)) {
      warnings.push('add "' + op.name + '" did not create a variable: the CSV importer only maps rows onto existing variables, and an appended .pro record is not picked up by FPWIN (use the IDE mapper 选定>> by hand)');
    }
    if (op.op === 'remove' && after.has(op.name)) {
      warnings.push('remove "' + op.name + '" did not take effect: the CSV importer never deletes variables');
    }
  }
  return {
    ok: true,
    verified: warnings.length === 0,
    warnings,
    project: abs,
    project_sha256: shaAfter,
    backup,
    changes: applied.changes,
    dialogs: imp.log,
    before: { globals: before.size, sha256: shaBefore },
    after: { globals: after.size, sha256: shaAfter },
    diff: variableDiff(before, after),
  };
}
// ---------------------------------------------------------------------------
// .pro write safety (P0-2 / P0-3): read → sha256 → dryRun/diff token → write
// to a temp file → disk read-back → atomic rename → <out>.review.json.
// ---------------------------------------------------------------------------
const WRITE_TOKEN_VERSION = 1;

function writeConfirmationToken({ source_sha256, ops, candidate_sha256 }) {
  return safety.sha256(safety.canonicalJson({
    v: WRITE_TOKEN_VERSION, source_sha256, ops, candidate_sha256,
  }));
}

function writePreflight(buf) {
  let v;
  try { v = prowrite.validate(buf); } catch (e) {
    return { ok: false, reasons: ['validate failed: ' + e.message] };
  }
  const reasons = [];
  if (!v.sizeMultipleOf0x800) reasons.push(`size ${v.size} is not a multiple of 0x800`);
  if (Array.isArray(v.warnings) && v.warnings.length) reasons.push(`source has ${v.warnings.length} parser warning(s)`);
  if (!(v.usedLength >= 0x800 && v.usedLength <= v.size)) reasons.push(`usedLength ${v.usedLength} is outside the container`);
  return {
    ok: reasons.length === 0, reasons,
    size: v.size, usedLength: v.usedLength, records: v.records, objects: v.objects,
    pous: v.pous.length, globals: v.globals,
  };
}

function summarizeProWrite(before, after, steps, buf, candidate) {
  return {
    bytes: { before: buf.length, after: candidate.length, delta: candidate.length - buf.length },
    pous: {
      before: before.pous.length, after: after.pous.length,
      added: after.pous.filter((n) => !before.pous.includes(n)),
      removed: before.pous.filter((n) => !after.pous.includes(n)),
    },
    globals: {
      before: before.globals, after: after.globals,
      delta: before.globals == null || after.globals == null ? null : after.globals - before.globals,
    },
    records: { before: before.records, after: after.records },
    objects: { before: before.objects, after: after.objects },
    usedLength: { before: before.usedLength, after: after.usedLength },
    steps: steps.map((s) => ({
      op: s.op, name: s.name || s.pou || null, vars: s.vars || null,
      appendedBytes: s.appendedBytes == null ? null : s.appendedBytes,
    })),
    warnings: after.warnings,
  };
}

async function toolProWrite({ file, out, ops, dryRun = false, overwrite = false, expected_sha256, diff_sha256 }) {
  const abs = checkInputPath(file, 'file');
  if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
  const outAbs = out ? checkOutputPath(out, 'out') : null;
  if (!dryRun && !outAbs) throw new Error('out is required unless dryRun:true（不提供原地写入，避免误伤）');
  if (outAbs && outAbs.toLowerCase() === abs.toLowerCase()) throw new Error('out must be different from file（拒绝原地写入）');
  if (!dryRun && outAbs && fs.existsSync(outAbs) && !overwrite) throw new Error(`out exists: ${outAbs}（要覆盖请传 overwrite:true）`);
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops must be a non-empty array');
  for (const op of ops) {
    if (op && op.op === 'copy_program_from' && op.from) checkInputPath(op.from, 'op.from');
  }

  let buf = fs.readFileSync(abs);
  const source_sha256 = safety.sha256(buf);
  if (expected_sha256 && expected_sha256 !== source_sha256) {
    throw new Error(`source .pro changed: expected_sha256=${expected_sha256}, actual=${source_sha256} — re-read with fpwin_pro_parse and preview again`);
  }
  if (!dryRun && !expected_sha256) {
    throw new Error('expected_sha256 is required for a real write: read the sha256 from fpwin_pro_parse, then run dryRun:true first');
  }
  const preflight = writePreflight(buf);
  if (!preflight.ok) throw new Error('refusing to write: ' + preflight.reasons.join('; '));

  const before = prowrite.validate(buf);
  const applied = prowrite.applyOps(buf, ops);
  const candidate = applied.buf;
  const steps = applied.steps;

  // 写入前后对比：新 POU 的正文必须能回读且与源一致
  const after = prowrite.validate(candidate);
  const candidate_sha256 = safety.sha256(candidate);
  const postflight = writePreflight(candidate);
  if (!postflight.ok) throw new Error('candidate failed post-apply validation: ' + postflight.reasons.join('; '));
  const previewCounts = summarizeProWrite(before, after, steps, buf, candidate);
  const proj2 = parseProject(candidate, { file: outAbs || abs });
  const contents2 = extractContents(candidate, proj2);
  const bodies = {};
  for (const p of pous(proj2)) {
    const s = pouSource(proj2, contents2, p).text;
    if (s != null) bodies[p.name] = s.length;
  }
  const token = writeConfirmationToken({ source_sha256, ops, candidate_sha256 });
  const sourceUnchanged = () => safety.sha256(fs.readFileSync(abs)) === source_sha256;

  const newPous = after.pous.filter((n) => !before.pous.includes(n));
  if (dryRun) {
    return {
      ok: true, input: abs, output: null, dryRun: true,
      source_sha256, candidate_sha256, diff_sha256: token,
      diff: previewCounts,
      confirmation: {
        expected_sha256: source_sha256,
        diff_sha256: token,
        note: 'call again with dryRun:false, the same file+ops, and these two values to confirm exactly this change',
      },
      steps, before, after, newPous, bodyChars: bodies,
    };
  }

  if (!diff_sha256) throw new Error('diff_sha256 is required for a real write: run dryRun:true first and pass the returned diff_sha256');
  if (diff_sha256 !== token) throw new Error('diff_sha256 does not match the current source+ops: preview again with dryRun:true');
  if (!sourceUnchanged()) throw new Error('source .pro changed during preview; preview again');

  // Atomic publish: write to a sibling temp file, read it back from disk, then rename.
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  const tmp = path.join(path.dirname(outAbs), `.${path.basename(outAbs)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, candidate);
  try {
    const disk = fs.readFileSync(tmp);
    if (!disk.equals(candidate)) throw new Error('disk read-back mismatch after writing the temp file');
    const diskValidate = prowrite.validate(disk);
    if (diskValidate.pous.length !== after.pous.length || diskValidate.globals !== after.globals) {
      throw new Error('read-back re-parse mismatch');
    }
    if (!sourceUnchanged()) throw new Error('source .pro changed while writing; aborting (output not published)');
    if (fs.existsSync(outAbs) && !overwrite) throw new Error(`out exists: ${outAbs}`);
    fs.renameSync(tmp, outAbs);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw e;
  }

  const finalBuf = fs.readFileSync(outAbs);
  const output_sha256 = safety.sha256(finalBuf);
  if (output_sha256 !== candidate_sha256) throw new Error('published output hash mismatch; review.json not written');
  if (!sourceUnchanged()) throw new Error('source .pro changed after publish; review the source before using this copy');

  const counts = {
    pous: after.pous.length, globals: after.globals, objects: after.objects,
    records: after.records, size: after.size, usedLength: after.usedLength,
  };
  const manifest = {
    manifest_version: 1,
    tool: 'fpwin_pro_write',
    created_at: new Date().toISOString(),
    source: { path: abs, sha256: source_sha256, size: buf.length },
    output: { path: outAbs, sha256: output_sha256, size: candidate.length, counts, warnings: after.warnings },
    diff_sha256,
    steps: steps.map((s) => ({ ...s })),
    verification: { readback: true, source_unchanged: true, parse_ok: true },
    requires_full_compile: true,
    compiled_by_mcp: false,
    note: 'Written by fpwin_pro_write. Not compiled. Open the copy in FPWIN Pro, compile all and review before use.',
  };
  const manifestPath = outAbs + '.review.json';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  return {
    ok: true, input: abs, output: outAbs, dryRun: false,
    source_sha256, output_sha256, diff_sha256,
    manifest: manifestPath,
    verification: { readback: true, source_unchanged: true, parse_ok: true, warnings: after.warnings },
    counts, diff: previewCounts, steps, before, after, newPous, bodyChars: bodies,
  };
}

async function toolVerifySaved({ file, manifest }) {
  const abs = checkInputPath(file, 'file');
  if (!fs.existsSync(abs)) throw new Error('file not found: ' + abs);
  const manifestAbs = checkInputPath(manifest || abs + '.review.json', 'manifest');
  if (!fs.existsSync(manifestAbs)) {
    throw new Error('review manifest not found: ' + manifestAbs + ' (expected <file>.review.json written by fpwin_pro_write)');
  }
  let info;
  try { info = JSON.parse(fs.readFileSync(manifestAbs, 'utf8')); } catch (e) {
    throw new Error('invalid review manifest JSON: ' + e.message);
  }
  const actual = fs.readFileSync(abs);
  const actual_sha256 = safety.sha256(actual);
  const checks = {
    manifest_version: info.manifest_version === 1,
    path_matches: !!(info.output && typeof info.output.path === 'string') &&
      path.resolve(info.output.path).toLowerCase() === abs.toLowerCase(),
    output_sha_matches: !!(info.output && info.output.sha256 === actual_sha256),
  };
  let parsed = null;
  let parseError = null;
  try {
    const v = prowrite.validate(actual);
    parsed = {
      counts: { pous: v.pous.length, globals: v.globals, objects: v.objects, records: v.records, size: v.size, usedLength: v.usedLength },
      warnings: v.warnings,
    };
  } catch (e) { parseError = e.message; }
  checks.parse_ok = !!parsed;
  checks.counts_match = !!parsed && !!(info.output && info.output.counts) &&
    ['pous', 'globals', 'objects', 'records', 'size', 'usedLength'].every((k) => parsed.counts[k] === info.output.counts[k]);
  checks.warnings_match = !!parsed && JSON.stringify(parsed.warnings) === JSON.stringify((info.output && info.output.warnings) || []);

  const source = { path: (info.source && info.source.path) || null, present: false, same_as_recorded: null };
  if (source.path && fs.existsSync(source.path)) {
    source.present = true;
    source.same_as_recorded = safety.sha256(fs.readFileSync(source.path)) === info.source.sha256;
  }
  const ok = Object.values(checks).every(Boolean);
  return {
    ok, file: abs, manifest: manifestAbs,
    expected_sha256: (info.output && info.output.sha256) || null, actual_sha256,
    checks, counts: parsed && parsed.counts || null, warnings: parsed && parsed.warnings || null,
    parse_error: parseError, source, diff_sha256: info.diff_sha256 || null,
    review: info,
  };
}

const TOOLS = [
  {
    name: 'fpwin_info',
    description: 'Detect the local Control FPWIN Pro 7 installation: root, EXE, PE bitness, helper DLLs, registry lines, verified CLI forms and project formats.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolInfo,
  },
  {
    name: 'fpwin_doctor',
    description: 'Diagnose the environment for headless use: install layout, 32-bit EXE, and whether the delay-loaded PxMew (MEWNET) runtime can initialise — the known cause of an unhandled 0xC06D007E crash on project open.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolDoctor,
  },
  {
    name: 'fpwin_asc_parse',
    description: 'Parse a CoDeSys/FPWIN Pro .asc export offline (no IDE): project metadata, PLC types, POUs with languages, DUTs, globals, tasks, and optionally all IEC variable declarations.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path to the .asc file' },
        includeVariables: { type: 'boolean', description: 'Also return IEC variable declarations (VAR/VAR_INPUT/...)' },
        maxObjects: { type: 'number', description: 'Max list lengths in the response (default 2000)' },
      },
      required: ['file'],
    },
    handler: toolAscParse,
  },
  {
    name: 'fpwin_pro_inspect',
    description: 'Inspect a binary .pro project container offline: size/block alignment, header bytes, block table name offsets (SCOBJ_TAB, SCCONT_TAB, …), embedded metadata and printable strings.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path to the .pro file' },
        maxStrings: { type: 'number', description: 'Max strings to return (default 150)' },
      },
      required: ['file'],
    },
    handler: toolProInspect,
  },
  {
    name: 'fpwin_pro_parse',
    description: 'Parse a binary .pro project container offline (no IDE): walks the SC frames, rebuilds the object tree (project / PLC config / tasks / POUs / DUTs / globals) with object ids, parents and confirmed type codes (PROGRAM 0x0F, FUNCTION_BLOCK 0x10, FUNCTION 0x11, DUT 0x0C, global list 0x0D), and returns the POU list, DUT field lists, global variables, tasks and decoded SFC charts. Returns sha256 (pass it as expected_sha256 to fpwin_pro_write) and pagination metadata for every list. Validated against all 27 shipped .pro/.asc sample pairs (POUs 27/27, sources 79/79, POU declarations 300/300, DUT fields 84/84, global variables 99/99, task settings 653/653, program-to-task bindings 32/32, SFC charts 4/4 with 28/28 steps, 41/41 actions, 29/29 transitions, 22/22 transition bodies, 58/58 FROM/TO links).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Path to the .pro file' },
        tree: { type: 'boolean', description: 'Return the indented object tree (default true)' },
        includeFolders: { type: 'boolean', description: 'Keep folder pseudo-objects in the tree (default false)' },
        includeLanguage: { type: 'boolean', description: 'Detect each POU implementation language (LD / FBD / IL / SFC / ST) from the body section type code and body markers (default true)' },
        includeSource: { type: 'boolean', description: 'Also return the reconstructed source text of every POU (LD/FBD/IL/SFC text stored as zlib-compressed UTF-16LE)' },
        includeDeclarations: { type: 'boolean', description: 'Also return the decoded variable declarations of every POU (name / scope / type / initial value / comment)' },
        includeDuts: { type: 'boolean', description: 'Return the DUT (TYPE … END_TYPE) field lists (name / type / initial value / comment), default true' },
        includeGlobalVariables: { type: 'boolean', description: 'Return the global variable list(s) from the configuration VAR_GLOBAL block (name / type / address / initial value / comment), default true' },
        includeTasks: { type: 'boolean', description: 'Return the configured tasks with their SINGLE / INTERVAL / PRIORITY settings and the PROGRAMs assigned to each task (PROGRAM X WITH <task>), default true' },
        includeSfc: { type: 'boolean', description: 'Return decoded SFC charts (sequential function chart): per chart, element list (step / initial-step / final-step / transition / divergence / branch-start / branch-end / convergence) with sequence, kind, name, raw prev/next ids, resolved wiring (in/out), step action lists (name / qualifier / action body reference), transition FROM/TO steps and transition body language (LD / IL / FBD), default true' },
        maxSourceChars: { type: 'number', description: 'Truncate each source text to this many characters (default 4000)' },
        maxObjects: { type: 'number', description: 'Max rows to return (default 2000)' },
        offset: { type: 'number', description: 'Pagination offset applied to every list (default 0); see pagination.lists.*.next_offset' },
      },
      required: ['file'],
    },
    handler: toolProParse,
  },
  {
    name: 'fpwin_pro_write',
    description: 'Write to a .pro container (append-only, verified against FPWIN Pro 7.5.2.0). Always writes to a separate out file — in-place writing is refused. Safe flow: (1) read sha256 from fpwin_pro_parse; (2) call with dryRun:true + expected_sha256 to get a structured diff and diff_sha256; (3) call again with dryRun:false + expected_sha256 + diff_sha256 + out. The candidate is validated, written to a temp file, read back from disk, then atomically renamed; a sibling <out>.review.json records hashes/counts; verify with fpwin_verify_saved. Ops: add_global_vars (vars or preset:"scan"), add_program (name + decls + body), copy_program_from (pull a POU body/decls from another .pro), add_task_binding, set_object_text, grow_object_text, set_pou_text. Appends at the next 0x800 page boundary and leaves .idx pages alone. Not compiled by this tool: compile in FPWIN Pro and review.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Source .pro to read (never modified)' },
        out: { type: 'string', description: 'Destination .pro to write (required unless dryRun)' },
        overwrite: { type: 'boolean', description: 'Allow replacing an existing out file (default false)' },
        dryRun: { type: 'boolean', description: 'Build, validate and return a structured diff + diff_sha256 without writing (default false)' },
        expected_sha256: { type: 'string', description: 'Source .pro sha256 from fpwin_pro_parse. Required for dryRun:false; recommended for dryRun:true (mismatch is refused).' },
        diff_sha256: { type: 'string', description: 'Confirmation token from dryRun:true. Required for dryRun:false: binds the exact source hash + ops + candidate output.' },
        ops: {
          type: 'array',
          description: 'Ordered write operations',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', description: 'add_global_vars | add_program | copy_program_from' },
              vars: { type: 'array', description: 'add_global_vars: [{name,type,init,addr}]', items: { type: 'object' } },
              preset: { type: 'string', description: 'add_global_vars: "scan" 使用通用扫码流程的 7 个全局变量' },
              name: { type: 'string', description: 'add_program / copy_program_from: POU 名' },
              decls: { type: 'array', description: '局部声明 [{name,type,init,scope}]', items: { type: 'object' } },
              body: { type: 'string', description: 'add_program: 正文文本（LD 的 BODY…END_BODY 或 ST）' },
              from: { type: 'string', description: 'copy_program_from: 源 .pro 路径' },
              parent: { type: 'number', description: '可选：POU 文件夹对象 id（默认自动查找 type 0x04 的 POU 文件夹）' },
            },
            required: ['op'],
          },
        },
      },
      required: ['file', 'ops'],
    },
    handler: toolProWrite,
  },
  {
    name: 'fpwin_verify_saved',
    description: 'Verify a .pro copy written by fpwin_pro_write against its sibling <out>.review.json: output sha256, manifest path/version, re-parse counts and warnings. Also reports whether the original source still matches the recorded hash (informational).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'The output .pro written by fpwin_pro_write' },
        manifest: { type: 'string', description: 'Review manifest path (default: <file>.review.json)' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    handler: toolVerifySaved,
  },
  {
    name: 'fpwin_open_project',
    description: 'Open a project in the FPWIN Pro GUI. Optionally auto-answers the "project was created by FPWIN Pro 6, convert?" prompt and reports windows, dialogs and file changes.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        autoConfirm: { type: 'boolean', description: 'Click 是(Y) on the version-conversion prompt (default true)' },
        waitMs: { type: 'number', description: 'Wait before inspecting windows (default 8000)' },
      },
      required: ['file'],
    },
    handler: toolOpenProject,
  },
  {
    name: 'fpwin_snapshot',
    description: 'Verified headless path: copy a .pro into a work dir and run "create_snapshot_from_file_project", returning new/changed files (converted .pro, .log, .ini) plus any dialogs. Never mutates the input project.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        outputDir: { type: 'string', description: 'Work directory (default: sibling folder fpwin-snapshot-<ts>)' },
        timeoutMs: { type: 'number' },
        autoConfirm: { type: 'boolean' },
      },
      required: ['file'],
    },
    handler: toolSnapshot,
  },
  {
    name: 'fpwin_batch',
    description: 'Run the IDE batch parser: "<exe> [project] /batch \\"<commands>\\"". Captures OS dialogs (the build reports syntax errors and confirmations through dialogs) and reports syntax-error text, exit state and verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        commands: { type: 'string', description: 'Inline batch command text' },
        projectFile: { type: 'string' },
        timeoutMs: { type: 'number' },
        autoConfirm: { type: 'boolean', description: 'Click 确定 on dialogs as they appear' },
      },
      required: ['commands'],
    },
    handler: toolBatch,
  },
  {
    name: 'fpwin_windows',
    description: 'List top-level windows/dialogs of a running FPWIN Pro process, or click a named dialog button (e.g. 确定 / 是(&Y)). Useful for scripted dialog handling.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'number' },
        clickButton: { type: 'string', description: 'Button caption to click in the #32770 dialog' },
      },
      required: ['pid'],
    },
    handler: toolWindows,
  },

  {
    name: 'fpwin_plc_probe',
    description: 'Discover how a PLC can be reached: local COM ports + Panasonic USB-COM adapters, and whether the PLC answers MEWTOCOL-COM RT over TCP/UDP (host) or over a COM port (com, via the serial bridge). Start here for joint debugging.',
    inputSchema: {
      type: 'object',
      properties: { ...PLC_LINK_PROPS },
      additionalProperties: false,
    },
    handler: toolPlcProbe,
  },
  {
    name: 'fpwin_plc_status',
    description: 'Read the PLC status over MEWTOCOL-COM (RT): CPU type/version, RUN/STOP, error flag and self-diagnostic code. Works against a real FP series PLC over TCP/UDP 5007, over a COM port (transport=serial + com), or against tools/mockplc.js.',
    inputSchema: {
      type: 'object',
      properties: { ...PLC_LINK_PROPS },
      additionalProperties: false,
    },
    handler: toolPlcStatus,
  },
  {
    name: 'fpwin_plc_read',
    description: 'Read word/bit areas from a PLC over MEWTOCOL-COM. points: [{area:"DT"|"SD"|"R"|"X"|"Y", address, count}]; word areas return integers, bit areas return 0/1. Counts > 27 words are split into several frames automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PLC_LINK_PROPS,
        points: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              area: { type: 'string', enum: ['DT', 'SD', 'R', 'X', 'Y'] },
              address: { type: 'number' },
              count: { type: 'number' },
            },
            required: ['area', 'address'],
            additionalProperties: false,
          },
        },
      },
      required: ['points'],
      additionalProperties: false,
    },
    handler: toolPlcRead,
  },
  {
    name: 'fpwin_plc_write',
    description: 'Write word/bit areas to a PLC over MEWTOCOL-COM. writes: [{area,address,values:[...]}] (DT/SD take 16-bit integers, R/X/Y take 0/1). The client validates the response BCC and reports PLC error codes.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PLC_LINK_PROPS,
        writes: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              area: { type: 'string', enum: ['DT', 'SD', 'R', 'X', 'Y'] },
              address: { type: 'number' },
              values: { type: 'array', items: { type: 'number' } },
            },
            required: ['area', 'address', 'values'],
            additionalProperties: false,
          },
        },
      },
      required: ['writes'],
      additionalProperties: false,
    },
    handler: toolPlcWrite,
  },
  {
    name: 'fpwin_plc_monitor',
    description: 'Poll points N times (default 5 x 1000 ms) and return timestamped samples - a lightweight trend/monitor snapshot for commissioning checks.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PLC_LINK_PROPS,
        samples: { type: 'number', description: '1..60 (default 5)' },
        intervalMs: { type: 'number', description: '100..60000 (default 1000)' },
        points: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              area: { type: 'string', enum: ['DT', 'SD', 'R', 'X', 'Y'] },
              address: { type: 'number' },
              count: { type: 'number' },
            },
            required: ['area', 'address'],
            additionalProperties: false,
          },
        },
      },
      required: ['points'],
      additionalProperties: false,
    },
    handler: toolPlcMonitor,
  },
  {
    name: 'fpwin_variables_export',
    description: 'Export the project variables to a CSV through the real IDE (项目 > 导出 > 变量作为CSV文件) - UTF-16LE, semicolon separated. Requires an interactive desktop session.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '.pro path' },
        out: { type: 'string', description: 'CSV output path' },
        scope: { type: 'string', enum: ['global', 'all'], description: 'global variable list (default) or all project variables' },
      },
      required: ['project', 'out'],
      additionalProperties: false,
    },
    handler: toolVariablesExport,
  },
  {
    name: 'fpwin_variables_import',
    description: 'Import a variables CSV into the project through the real IDE (项目 > 导入 > 变量的CSV文件), answer the per-variable "replace?" prompts, save, and return the before/after variable diff parsed from the .pro. A .bak copy of the project is written first.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        csv: { type: 'string' },
        scope: { type: 'string', enum: ['global', 'all'] },
        expected_sha256: { type: 'string', description: 'Optional: refuse if the .pro no longer matches this sha256' },
        patchOps: { type: 'array', description: 'optional edits applied to the CSV before import: {op:"set"|"add"|"remove",...}', items: { type: 'object' } },
      },
      required: ['project', 'csv'],
      additionalProperties: false,
    },
    handler: toolVariablesImport,
  },
  {
    name: 'fpwin_variables_apply',
    description: 'One-shot headless change: export the variables CSV through the IDE, apply ops (set/add/remove) in UTF-16, import it back through the IDE and save. Returns the parsed before/after diff and the backup path.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string' },
        scope: { type: 'string', enum: ['global', 'all'] },
        expected_sha256: { type: 'string', description: 'Optional: refuse if the .pro no longer matches this sha256' },
        ops: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['set', 'add', 'remove'] },
              name: { type: 'string' },
              field: { type: 'string', enum: ['scope', 'name', 'addressIec', 'addressFp', 'type', 'initial', 'comment'] },
              value: { type: 'string' },
              type: { type: 'string' },
              initial: { type: 'string' },
              comment: { type: 'string' },
              addressIec: { type: 'string' },
              addressFp: { type: 'string' },
            },
            required: ['op', 'name'],
            additionalProperties: false,
          },
        },
      },
      required: ['project', 'ops'],
      additionalProperties: false,
    },
    handler: toolVariablesApply,
  },
];

// ---------------------------------------------------------------------------
// Tool safety metadata (P0-1): MCP annotations + read-only filtering.
// A tool that can write a file, drive the IDE or touch a live PLC is mutating;
// read-only mode hides it from tools/list and refuses tools/call.
// ---------------------------------------------------------------------------
const MUTATING_TOOLS = new Set([
  'fpwin_pro_write', 'fpwin_open_project', 'fpwin_snapshot', 'fpwin_batch', 'fpwin_windows',
  'fpwin_plc_write', 'fpwin_variables_export', 'fpwin_variables_import', 'fpwin_variables_apply',
]);
const DESTRUCTIVE_TOOLS = new Set([
  'fpwin_open_project', 'fpwin_batch', 'fpwin_windows', 'fpwin_plc_write',
  'fpwin_variables_import', 'fpwin_variables_apply',
]);
const NETWORK_TOOLS = new Set([
  'fpwin_plc_probe', 'fpwin_plc_status', 'fpwin_plc_read', 'fpwin_plc_write', 'fpwin_plc_monitor',
]);
function toolAnnotations(tool) {
  return {
    readOnlyHint: !MUTATING_TOOLS.has(tool.name),
    destructiveHint: DESTRUCTIVE_TOOLS.has(tool.name),
    openWorldHint: NETWORK_TOOLS.has(tool.name),
  };
}
function visibleTools() {
  return READ_ONLY ? TOOLS.filter((t) => !MUTATING_TOOLS.has(t.name)) : TOOLS;
}
function toolView(tool) {
  return {
    name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
    annotations: toolAnnotations(tool),
  };
}
function serverInstructions() {
  return [
    'FPWIN Pro 7 MCP (offline .pro/.asc + MEWTOCOL PLC online). Start with fpwin_info and fpwin_doctor; .asc/.pro tools are offline and IDE-free.',
    READ_ONLY ? 'READ-ONLY mode: mutating tools are hidden and refused.' : 'Write mode: mutating tools are available; preview before writing.',
    'File write flow: fpwin_pro_parse returns sha256 -> fpwin_pro_write {dryRun:true, expected_sha256, ops} returns diff + diff_sha256 -> fpwin_pro_write {dryRun:false, expected_sha256, diff_sha256, out, ops} -> fpwin_verify_saved {file}. Writes go to a new out file, never in place; <out>.review.json is written next to it. Compile in FPWIN Pro after writing; static checks do not replace a compile.',
    'Optional path policy: --root DIR (repeatable) / --output DIR or FPWIN_ROOTS / FPWIN_OUTPUT confine reads and writes. UNC paths, alternate data streams and device names are refused.',
    'PLC tools talk to a live device: fpwin_plc_write changes PLC memory; read or monitor first and keep addresses explicit.',
    CONFIG_ROOTS.length ? 'Configured roots: ' + CONFIG_ROOTS.join('; ') : 'No root restriction configured.',
    CONFIG_OUTPUT ? 'Output directory: ' + CONFIG_OUTPUT : 'No output directory configured.',
  ].join(' ');
}

// ---------------------------------------------------------------------------
// MCP stdio transport
// ---------------------------------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handleToolCall(id, params) {
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) return replyError(id, -32602, `unknown tool: ${params.name}`);
  if (READ_ONLY && MUTATING_TOOLS.has(tool.name)) {
    return reply(id, {
      content: [{ type: 'text', text: JSON.stringify({ error: `tool ${tool.name} is disabled in read-only mode (start without --read-only / FPWIN_READ_ONLY to enable it)` }, null, 2) }],
      isError: true,
    });
  }
  try {
    const args = params.arguments || {};
    const result = await tool.handler(args);
    const payload = { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    // MCP structuredContent: object results are also returned as a JSON object.
    if (result && typeof result === 'object' && !Array.isArray(result)) payload.structuredContent = result;
    reply(id, payload);
  } catch (err) {
    reply(id, {
      content: [{ type: 'text', text: JSON.stringify({ error: String(err && err.message || err) }, null, 2) }],
      isError: true,
    });
  }
}

let buffer = '';
function startServer() {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const { id, method, params } = msg;
      if (method === 'initialize') {
        reply(id, {
          protocolVersion: (params && params.protocolVersion) || '2026-07-28',
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: serverInstructions(),
        });
      } else if (method === 'tools/list') {
        reply(id, {
          tools: visibleTools().map(toolView),
        });
      } else if (method === 'tools/call') {
        handleToolCall(id, params);
      } else if (method === 'ping') {
        reply(id, {});
      } else if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        // notification: no response
      } else if (id !== undefined) {
        replyError(id, -32601, `method not found: ${method}`);
      }
    }
  });

  process.stdin.on('end', () => process.exit(0));
}

// Tool-call entry point for shells where piped stdio is blocked (DSH sandbox) or
// for quick manual checks:
//   node server.js --call fpwin_pro_parse '{"file":"x.pro"}'
//   node server.js --call fpwin_asc_parse args.json
if (require.main === module && (process.argv.includes('--help') || process.argv.includes('-h'))) {
  console.log([
    'FPWIN Pro 7 MCP server (MCP stdio, newline-delimited JSON-RPC)',
    'usage: node server.js [--read-only] [--root DIR ...] [--output DIR]',
    '       node server.js --call <tool> \'<json args or args.json>\'',
    '       node server.js --self-test <file> [--vars]',
    '',
    '--read-only            hide and refuse every mutating tool (or set FPWIN_READ_ONLY=1)',
    '--root DIR             allowed input directory; repeatable (or FPWIN_ROOTS, semicolon-separated)',
    '--output DIR           required parent for files written by fpwin_pro_write / fpwin_snapshot / CSV export (or FPWIN_OUTPUT)',
    'Write flow: fpwin_pro_parse (sha256) -> fpwin_pro_write dryRun:true (diff_sha256) -> fpwin_pro_write dryRun:false -> fpwin_verify_saved',
  ].join('\n'));
  process.exit(0);
} else if (require.main === module && process.argv[2] === '--call') {
  (async () => {
    const toolName = process.argv[3];
    const rawArgs = process.argv[4] || '{}';
    const tool = TOOLS.find((t) => t.name === toolName);
    if (!tool) { console.error('unknown tool: ' + toolName + ' (have: ' + visibleTools().map((t) => t.name).join(', ') + ')'); process.exit(2); }
    if (READ_ONLY && MUTATING_TOOLS.has(tool.name)) {
      console.error('tool disabled in read-only mode: ' + tool.name + ' (start without --read-only / FPWIN_READ_ONLY to enable it)');
      process.exit(2);
    }
    let args = {};
    try {
      const text = fs.existsSync(rawArgs) ? fs.readFileSync(rawArgs, 'utf8') : rawArgs;
      args = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (e) {
      console.error('invalid JSON args: ' + e.message);
      process.exit(2);
    }
    try {
      const out = await tool.handler(args);
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    } catch (e) {
      console.error('tool error: ' + e.message);
      process.exit(1);
    }
  })();
} else if (require.main === module && process.argv[2] === '--self-test') {
  const target = process.argv[3];
  const withVars = process.argv.includes('--vars');
  (async () => {
    if (!target) { console.error('usage: node server.js --self-test <file>'); process.exit(2); }
    const abs = path.resolve(target);
    const isPro = /\.pro$/i.test(abs);
    const out = isPro ? await toolProInspect({ file: abs, maxStrings: 400 }) : await toolAscParse({ file: abs, includeVariables: withVars, maxObjects: 400 });
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  })();
} else if (require.main === module) {
  startServer();
}

module.exports = {
  TOOLS, toolPlcStatus, toolPlcRead, toolPlcWrite, toolPlcMonitor, toolPlcProbe,
  toolProParse, toolProWrite, toolVerifySaved, toolAnnotations, visibleTools,
  READ_ONLY, MUTATING_TOOLS, DESTRUCTIVE_TOOLS, CONFIG_ROOTS, CONFIG_OUTPUT,
};
