'use strict';
/**
 * lib/ide.js - drive the real FPWIN Pro 7 window for the two project-level
 * operations the IDE only exposes as menu commands:
 *
 *   export variables -> CSV   (项目 > 导出 > 变量作为CSV文件 > 全局变量 / 全部项目变量)
 *   import variables <- CSV   (项目 > 导入 > 变量的CSV文件 > 全局变量 / 全部项目变量)
 *
 * Primitives live in ideauto.ps1 (menu keys + Win32 dialog handling, verified in
 * work/ide/). Menu positions were measured on FPWIN Pro 7.5.2.0 (Chinese UI):
 *   项目: 1新建 2打开 3打开最近 4保存 5另存为 6关闭 7导入 8导出
 *   导出子菜单: 1对象 2在导航栏中选择对象 3变量作为CSV文件 4程序代码和PLC配置
 *   导入子菜单: 1对象 2变量的CSV文件
 *   变量子菜单: 1全局变量 2全部项目变量
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'ideauto.ps1');
const POWERSHELL = process.env.FPWIN_POWERSHELL || 'powershell.exe';

function run(mode, params = {}, timeoutMs = 240000) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Mode', mode];
  const map = { Project: '-Project', Out: '-Out', Seq: '-Seq', Asc: '-Asc', TargetPid: '-TargetPid', TimeoutSec: '-TimeoutSec', WaitMs: '-WaitMs', Dlg: '-Dlg' };
  for (const [k, flag] of Object.entries(map)) {
    if (params[k] !== undefined && params[k] !== null && params[k] !== '') args.push(flag, String(params[k]));
  }
  const r = spawnSync(POWERSHELL, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return { status: r.status, stdout: (r.stdout || '').replace(/\r/g, ''), stderr: r.stderr || '' };
}

const lines = (out) => out.split('\n').map((s) => s.trim()).filter(Boolean);
function marker(out, name) {
  return lines(out).find((l) => l === name + '|' || l.startsWith(name + '|')) || null;
}
const sleep = (ms) => spawnSync(POWERSHELL, ['-NoProfile', '-Command', `Start-Sleep -Milliseconds ${ms}`], { windowsHide: true });

function state() {
  const r = run('state', {});
  const pid = /PID\|(\d+)/.exec(r.stdout);
  const title = /TITLE\|(.*)$/m.exec(r.stdout);
  const dialogs = lines(r.stdout).filter((l) => l.startsWith('DLG|')).map((l) => l.slice(4));
  return { pid: pid ? Number(pid[1]) : null, title: title ? title[1].trim() : null, dialogs, raw: r.stdout };
}

function waitForDialog(titleMatch, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = state();
    const hit = s.dialogs.find((d) => titleMatch.test(d));
    if (hit) return hit;
    sleep(400);
  }
  return null;
}

function waitForProject(timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = state();
    if (s.title && /\.pro/i.test(s.title)) return s;
    sleep(500);
  }
  return null;
}

function waitForNoProject(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = state();
    if (!s.pid) return { closed: true };
    if (/起始页/.test(s.title || '') && !s.dialogs.length) return { closed: false, appRunning: true };
    sleep(400);
  }
  return null;
}

function menuOpen() {
  return /MENU\|open/.test(run('menucheck', {}).stdout);
}

/**
 * The frame title appears long before the IDE has finished loading the project,
 * and keys sent during that window are swallowed - the menu never opens, which
 * looks like "the export menu did not open a save dialog". Probe with ALT+P until
 * a popup really appears, then close it again.
 */
/** Clear leftover modal dialogs (a stale save dialog blocks every menu). */
function dismissDialogs(max = 6) {
  for (let i = 0; i < max; i++) {
    const s = state();
    if (!s.dialogs.length) return true;
    const cancel = clickButton('取消');
    if (!marker(cancel.stdout, 'CLICKED')) {
      const no = clickButton('否(&N)');
      if (!marker(no.stdout, 'CLICKED')) keyDialog('ESC');
    }
    sleep(400);
  }
  return state().dialogs.length === 0;
}

function waitMenuReady(timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    run('keys', { Seq: 'ESC', WaitMs: 150 });
    run('keys', { Seq: 'ALT+P', WaitMs: 400 });
    if (menuOpen()) {
      run('keys', { Seq: 'ESC', WaitMs: 200 });
      return true;
    }
    sleep(1500);
  }
  return false;
}

function openProject(file, opts = {}) {
  // Close the project gracefully first; only if the IDE refuses to go away (it can
  // sit on a modal dialog forever) force it, otherwise the .pro stays locked and
  // the next start never gets to the project.
  if (state().pid) {
    closeProject();
    for (let i = 0; i < 8 && state().pid; i++) sleep(500);
    if (state().pid) { closeApp(); sleep(700); }
    for (let i = 0; i < 6 && state().pid; i++) sleep(500);
    if (state().pid) { run('forceclose', {}); sleep(900); }
  }
  const r = run('open', { Project: file, TimeoutSec: opts.timeoutSec || 120 }, 200000);
  // The project may take a while, and a dirty database shows a recovery dialog that
  // can appear a few seconds after the window is up. Poll both conditions.
  const deadline = Date.now() + 45000;
  let recovered = false;
  while (Date.now() < deadline) {
    const s = state();
    if (s.title && /\.pro/i.test(s.title)) { run('movewin', {}); return state(); }
    if (s.dialogs.some((d) => /项目管理器恢复/.test(d))) {
      if (!recovered) {
        run('movewin', {});
        run('dlgclick', { Seq: '使用备份(&B)' });
        recovered = true;
      }
    }
    sleep(600);
  }
  if (marker(r.stdout, 'OPENED')) { run('movewin', {}); return state(); }
  throw new Error('FPWIN could not open the project: ' + (r.stdout.trim().slice(-300) || state().dialogs.join('|')));
}

function save() {
  run('keys', { Seq: 'ESC,CTRL+S', WaitMs: 1200 });
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const s = state();
    if (!s.dialogs.length) return { ok: true };
    for (const d of s.dialogs) {
      const r1 = run('dlgclick', { Seq: '是(&Y)' });
      if (!marker(r1.stdout, 'CLICKED')) run('dlgkey', { Seq: 'ENTER' });
    }
    sleep(600);
  }
  return { ok: false, dialogs: state().dialogs };
}

function clickButton(text, dlgTitle) {
  return run('dlgclick', dlgTitle ? { Seq: text, Dlg: dlgTitle } : { Seq: text });
}
function keyDialog(seq = 'ENTER', dlgTitle) {
  return run('dlgkey', dlgTitle ? { Seq: seq, Dlg: dlgTitle } : { Seq: seq });
}

function fillFileDialog(filePath) {
  const r = run('filedlg', { Out: filePath }, 180000);
  if (!marker(r.stdout, 'SAVED') && !marker(r.stdout, 'FAILED')) return r;
  if (!fs.existsSync(filePath)) throw new Error('file dialog was not completed: ' + r.stdout.trim().slice(-300));
  return r;
}

function closeProject(opts = {}) {
  if (!state().pid) return { closed: true };
  if (/起始页/.test(state().title || '')) { closeApp(); return { closed: true }; }
  // 项目 > 关闭
  run('keys', { Seq: 'ESC,ALT+P,DOWN,DOWN,DOWN,DOWN,DOWN,ENTER', WaitMs: 900 });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const s = state();
    if (!s.pid) return { closed: true };
    if (s.dialogs.length) {
      const want = opts.save === true ? '是(&Y)' : '否(&N)';
      const r = run('dlgclick', { Seq: want });
      if (!marker(r.stdout, 'CLICKED')) run('dlgkey', { Seq: 'ENTER' });
    }
    if (/起始页/.test(s.title || '')) { closeApp(); return { closed: true }; }
    sleep(400);
  }
  return { closed: false, title: state().title };
}

function closeApp() {
  if (!state().pid) return { closed: true };
  run('close', {});
  const s = waitForNoProject(15000);
  return { closed: !state().pid, ...(s || {}) };
}

/** Menu navigation counts measured on 7.5.2.0. */
function menuSeq({ menu, sub, subsub }) {
  const DOWN = (n) => Array(n).fill('DOWN').join(',');
  const parts = ['ESC', 'ALT+P', DOWN(menu - 1), 'RIGHT', DOWN(sub - 1)];
  if (subsub !== undefined) parts.push('RIGHT', DOWN(subsub - 1));
  parts.push('ENTER');
  return parts.filter(Boolean).join(',');
}
const MENU = {
  importObject: menuSeq({ menu: 7, sub: 1 }),
  importCsv: menuSeq({ menu: 7, sub: 2, subsub: 1 }),
  importCsvAll: menuSeq({ menu: 7, sub: 2, subsub: 2 }),
  exportObject: menuSeq({ menu: 8, sub: 1 }),
  exportCsv: menuSeq({ menu: 8, sub: 3, subsub: 1 }),
  exportCsvAll: menuSeq({ menu: 8, sub: 3, subsub: 2 }),
};

/**
 * Walk a menu path in two steps: open the top menu first, give the popup time to
 * render, then do the rest. Sending the whole chain in one SendInput burst is
 * unreliable on this MFC UI (the submenu is not there yet when RIGHT arrives, so
 * the whole sequence is silently dropped while the top menu stays open).
 */
function sendMenu(name) {
  const path = {
    importObject: { menu: 7, sub: 1 },
    importCsv: { menu: 7, sub: 2, subsub: 1 },
    importCsvAll: { menu: 7, sub: 2, subsub: 2 },
    exportObject: { menu: 8, sub: 1 },
    exportCsv: { menu: 8, sub: 3, subsub: 1 },
    exportCsvAll: { menu: 8, sub: 3, subsub: 2 },
  }[name];
  if (!path) throw new Error('unknown menu: ' + name);
  // One SendInput burst: Activate() runs once at the start, so the popup is still
  // open when the arrow keys arrive. Sending the arrows as a second call
  // re-activates the frame and closes the popup, which is why the menu silently
  // did nothing (the '导出' item was never reached).
  const DOWN = (n) => Array(n).fill('DOWN').join(',');
  const seq = ['ALT+P', DOWN(path.menu - 1), 'RIGHT', DOWN(path.sub - 1)];
  if (path.subsub !== undefined) {
    seq.push('RIGHT');
    seq.push(DOWN(path.subsub - 1));
  }
  seq.push('ENTER');
  run('keys', { Seq: 'ESC', WaitMs: 250 });
  run('keys', { Seq: seq.filter(Boolean).join(','), WaitMs: 1600 });
}

/** Export the project's variables to a UTF-16 CSV via the IDE's own exporter. */
function iniFile(projectFile) {
  return projectFile.replace(/\.pro$/i, '') + '.ini';
}

function readIni(file) {
  if (!fs.existsSync(file)) return { bom: true, text: '' };
  const buf = fs.readFileSync(file);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { bom: true, text: buf.slice(2).toString('utf16le') };
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { bom: false, text: buf.slice(3).toString('utf8') };
  return { bom: false, text: buf.toString('utf8') };
}

function writeIni(file, ini) {
  const data = ini.bom
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(ini.text, 'utf16le')])
    : Buffer.from(ini.text, 'utf8');
  fs.writeFileSync(file, data);
}

/**
 * Point the IDE's CSV exporter at `dir`. The project .ini remembers the last
 * export folder, so the save dialog opens already in `dir` with the project's
 * default file name and a plain Enter is enough - no file name has to be typed.
 *
 * Typing the path was unreliable: the file-name control of that dialog is a
 * ComboBoxHost pane (not an Edit), so the UIA ValuePattern/paste path silently
 * failed and the exporter wrote "front.csv" into the remembered folder instead
 * of the requested path (that is the "exporter did not write <path>" failure).
 */
function setExportDirectory(projectFile, dir) {
  const file = iniFile(projectFile);
  const ini = readIni(file);
  const lines = ini.text.split(/\r?\n/);
  const value = 'Directory=' + dir.replace(/[\\/]+$/, '') + '\\';
  const headerIdx = lines.findIndex((l) => /^\s*\[FileExport\\Csv\]\s*$/i.test(l));
  if (headerIdx < 0) {
    if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    lines.push('[FileExport\\Csv]', value, 'Filter=CSV文件(Unicode) (*.csv)');
  } else {
    let end = lines.length;
    for (let i = headerIdx + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) { end = i; break; }
    }
    let replaced = false;
    for (let i = headerIdx + 1; i < end; i++) {
      if (/^\s*Directory\s*=/i.test(lines[i])) { lines[i] = value; replaced = true; break; }
    }
    if (!replaced) lines.splice(headerIdx + 1, 0, value);
  }
  ini.text = lines.join('\r\n');
  writeIni(file, ini);
  return file;
}

function newestCsv(dir) {
  let best = null;
  let bestMs = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!/\.csv$/i.test(f)) continue;
    const full = path.join(dir, f);
    const ms = fs.statSync(full).mtimeMs;
    if (ms > bestMs) { bestMs = ms; best = full; }
  }
  return best;
}

function csvSnapshot(dirs) {
  const map = new Map();
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      if (!/\.csv$/i.test(f)) continue;
      const full = path.join(d, f);
      try { map.set(full, fs.statSync(full).mtimeMs); } catch (e) { /* race */ }
    }
  }
  return map;
}

/**
 * Newest *.csv that appeared (or was rewritten) after the snapshot. FPWIN ignores
 * the remembered export folder when it cannot use it, and has been seen to drop
 * the file straight into %TEMP%, so search the plausible folders instead of
 * trusting the .ini.
 */
function findNewCsv(dirs, before) {
  let best = null;
  let bestMs = 0;
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      if (!/\.csv$/i.test(f)) continue;
      const full = path.join(d, f);
      let ms;
      try { ms = fs.statSync(full).mtimeMs; } catch (e) { continue; }
      const old = before.get(full);
      if (old !== undefined && ms <= old) continue;
      if (ms > bestMs) { bestMs = ms; best = full; }
    }
  }
  return best;
}

function exportVariables(projectFile, outCsv, opts = {}) {
  const scope = opts.scope === 'all' ? 'all' : 'global';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpwin-csv-'));
  const searchDirs = [dir, os.tmpdir(), path.dirname(projectFile)];
  const beforeCsv = csvSnapshot(searchDirs);
  const ini = iniFile(projectFile);
  const iniBefore = fs.existsSync(ini) ? fs.readFileSync(ini) : null;
  const take = (produced, via) => {
    fs.mkdirSync(path.dirname(outCsv), { recursive: true });
    if (fs.existsSync(outCsv)) fs.unlinkSync(outCsv);
    fs.copyFileSync(produced, outCsv);
    try { fs.unlinkSync(produced); } catch (e) { /* kept if locked */ }
    return { file: outCsv, scope, bytes: fs.statSync(outCsv).size, via, exportedAs: path.basename(produced) };
  };
  try {
    setExportDirectory(projectFile, dir);
    openProject(projectFile);
    dismissDialogs();
    if (!waitMenuReady()) throw new Error('the IDE did not become ready for menu navigation');
  // the frame title appears before the IDE has finished building its menus and
    // panes; keys sent that early are swallowed. Settle, then retry the menu
    // navigation until the exporter's dialog really shows up.
    sleep(1200);
    const menuName = scope === 'all' ? 'exportCsvAll' : 'exportCsv';
    let dialog = null;
    for (let attempt = 0; attempt < 3 && !dialog; attempt++) {
      sendMenu(menuName);
      dialog = waitForDialog(/CSV导出|导出到文件|另存为|保存/, 8000);
      if (!dialog) sleep(900);
    }
    if (!dialog) throw new Error('the export menu did not open a save dialog (is the project fully loaded?)');

    // The IDE opens its save dialog straight in the remembered folder. Accept the
    // default name with Enter; if it shows an overwrite confirmation (stale file)
    // the same Enter answers it, so keep pressing until a CSV lands.
    const deadline = Date.now() + 30000;
    let enters = 0;
    while (Date.now() < deadline) {
      const produced = findNewCsv(searchDirs, beforeCsv);
      if (produced) return take(produced, 'default-name');
      const s = state();
      if (s.dialogs.length && enters < 8) {
        if (s.dialogs.some((d) => /保存CSV导出配置/.test(d))) {
          // "front.cse already exists" style prompt: do not touch that config.
          const no = clickButton('否(&N)', '保存CSV导出配置');
          if (!marker(no.stdout, 'CLICKED')) clickButton('取消', '保存CSV导出配置');
        } else if (s.dialogs.some((d) => /CSV导出/.test(d))) {
          // Column/dialect mapper: its default button is 保存导出配置, so click
          // 导出(&E) explicitly.
          const exp = clickButton('导出(&E)', 'CSV导出');
          if (!marker(exp.stdout, 'CLICKED')) keyDialog('ENTER', 'CSV导出');
        } else {
          // Overwrite confirmation on top of the save dialog, then the save button.
          const yes = clickButton('是(&Y)');
          if (!marker(yes.stdout, 'CLICKED')) {
            const saveIt = clickButton('保存(&S)');
            if (!marker(saveIt.stdout, 'CLICKED')) run('dlgkey', { Seq: 'ENTER' });
          }
        }
        enters++;
        sleep(900);
        continue;
      }
      sleep(500);
    }

    // Last resort: type the full path into the dialog (the old behaviour).
    if (state().dialogs.length) {
      fillFileDialog(outCsv);
      if (fs.existsSync(outCsv)) return { file: outCsv, scope, bytes: fs.statSync(outCsv).size, via: 'typed-path' };
    }
    throw new Error('the exporter wrote no CSV into ' + dir + ' (dialogs=' + state().dialogs.join('|') + ')');
  } finally {
    if (iniBefore) fs.writeFileSync(ini, iniBefore);
    closeProject();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

/**
 * Import a variables CSV into the project and save it.
 *
 * The flow (measured on 7.5.2.0) is: open dialog -> "CSV导入全局变量列表" mapper
 * (separator + row mapping, default button 保存导入配置(&S)!) -> click 导入(&I)
 * -> optional "替换存在的变量吗?" prompt (全是) -> optional "保存CSV导入配置"
 * (front.csi already exists: answer 否, we do not want to touch that config).
 *
 * Pressing Enter on the mapper dialog opens the .csi save prompt instead of
 * importing, which is what made the first automated attempt hang.
 */
/**
 * Check a CSV row in the import mapper and move it across with 选定(&A)>>.
 * FPWIN only maps rows onto existing variables, so a row for a brand new
 * variable is ignored unless it is selected here first (measured 2026-12-09).
 */
function selectImportRows(names, dlgTitle = '^CSV导入') {
  const log = [];
  for (const name of names || []) {
    const picked = run('listselect', { Seq: name, Dlg: dlgTitle });
    const first = lines(picked.stdout)[0] || '';
    const ok = /^SELECTED\|/.test(first);
    log.push({ name, selected: ok, detail: first.slice(0, 160) });
    if (!ok) continue;
    let moved = marker(clickButton('选定(&A) >>', dlgTitle).stdout, 'CLICKED');
    if (!moved) moved = marker(clickButton('选定(&A)>>', dlgTitle).stdout, 'CLICKED');
    if (!moved) moved = marker(clickButton('选定(&A)', dlgTitle).stdout, 'CLICKED');
    log[log.length - 1].moved = !!moved;
    sleep(300);
  }
  return log;
}

function importVariables(projectFile, csvFile, opts = {}) {
  const scope = opts.scope === 'all' ? 'all' : 'global';
  const log = [];
  try {
    openProject(projectFile);
    sendMenu(scope === 'all' ? 'importCsvAll' : 'importCsv');
    if (!waitForDialog(/从文件导入|打开/, 20000)) {
      throw new Error('import file dialog did not appear; dialogs=' + state().dialogs.join('|'));
    }
    fillFileDialog(csvFile);

    // The IDE immediately offers to save the import configuration as <name>.csi.
    // Decline - that config belongs to the project, not to this automation.
    const cfg = waitForDialog(/保存CSV导入配置/, 20000);
    if (cfg) {
      const cancel = clickButton('取消', '保存CSV导入配置');
      log.push('保存CSV导入配置 => ' + (marker(cancel.stdout, 'CLICKED') ? '取消' : 'NOT CLICKED'));
      sleep(600);
    }

    // The mapper ("CSV导入全局变量列表") has 保存导入配置(&S) as its default button,
    // so Enter there never imports; click 导入(&I) instead.
    if (!waitForDialog(/^CSV导入/, 15000)) {
      throw new Error('CSV import mapper did not appear; dialogs=' + state().dialogs.join('|'));
    }
    if (Array.isArray(opts.selectRows) && opts.selectRows.length) {
      const rows = selectImportRows(opts.selectRows);
      log.push('选定>> : ' + JSON.stringify(rows));
    }
    const imp = clickButton('导入(&I)', '^CSV导入');
    log.push('CSV导入 => ' + (marker(imp.stdout, 'CLICKED') ? '导入(&I)' : 'NOT CLICKED: ' + lines(imp.stdout).join(' ')));

    // One prompt per variable that already exists: "替换存在的变量吗?" -> 全是.
    const deadline = Date.now() + 150000;
    let rounds = 0;
    while (Date.now() < deadline) {
      const s = state();
      if (!s.dialogs.length) break;
      if (s.dialogs.some((d) => /^导入CSV文件/.test(d))) {
        const all = clickButton('全是', '^导入CSV文件');
        if (!marker(all.stdout, 'CLICKED')) {
          const yes = clickButton('是(&Y)', '^导入CSV文件');
          if (!marker(yes.stdout, 'CLICKED')) keyDialog('ENTER', '^导入CSV文件');
        }
        log.push('导入CSV文件 => 全是');
      } else if (s.dialogs.some((d) => /^导入项目/.test(d))) {
        clickButton('确定', '^导入项目');
        keyDialog('ENTER', '^导入项目');
        log.push('导入项目 => OK');
      } else {
        const d = s.dialogs[0];
        if (/Control FPWIN Pro 7/.test(d)) {
          clickButton('取消', 'Control FPWIN Pro 7');
          log.push(d + ' => 取消');
        } else {
          clickButton('确定', d);
          keyDialog('ENTER', d);
          log.push(d + ' => ENTER');
        }
      }
      rounds++;
      sleep(700);
      if (rounds > 200) break;
    }
    const saved = save();
    return { file: csvFile, scope, log, saved, remainingDialogs: state().dialogs };
  } finally {
    closeProject({ save: true });
  }
}

module.exports = {
  run, state, openProject, save, closeApp, closeProject,
  clickButton, keyDialog, fillFileDialog,
  exportVariables, importVariables, MENU, sendMenu, waitMenuReady, menuOpen,
  iniFile, readIni, writeIni, setExportDirectory, newestCsv,
};
