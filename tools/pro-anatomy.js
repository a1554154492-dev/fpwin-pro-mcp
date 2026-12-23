#!/usr/bin/env node
// tools/pro-anatomy.js —— .pro 容器解剖工具（把一轮逆向里的散脚本合并成一个可维护 CLI）
//
// 用法：
//   node tools/pro-anatomy.js hex      <file.pro> [offset] [len]
//   node tools/pro-anatomy.js tables   <file.pro>           # 五张 .dat/.idx 表目录
//   node tools/pro-anatomy.js slots    <file.pro>           # 四张 432B 表槽并排比对（差异位=指针/计数器）
//   node tools/pro-anatomy.js region   <file.pro>           # 各表区域首字节与尾部占用
//   node tools/pro-anatomy.js hdrstats <dir>                # 内容帧头部字段统计（定 +0x06 约定）
//   node tools/pro-anatomy.js zextract <file.pro> <outDir>  # 解出全部 zlib 正文
//   node tools/pro-anatomy.js poushape <file.pro> [pou]     # POU 的对象/段/内容帧形状
//
// 读取一律用 lib/proparse.js；本工具不改任何文件。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const P = require('../lib/proparse');

const [cmd, fileArg, a1, a2] = process.argv.slice(2);
const need = (f) => { if (!f || !fs.existsSync(f)) { console.error('file not found: ' + f); process.exit(2); } };

function hex() {
  const buf = fs.readFileSync(fileArg);
  const from = parseInt(a1 || '0', 0);
  const len = parseInt(a2 || '256', 0);
  for (let i = 0; i < len; i += 16) {
    const c = buf.subarray(from + i, from + i + 16);
    const h = [...c].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const s = [...c].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    console.log(`${(from + i).toString(16).padStart(8, '0')}  ${h.padEnd(47)}  |${s}|`);
  }
}

function tables() {
  const buf = fs.readFileSync(fileArg);
  const proj = P.parseProject(buf, { file: fileArg });
  const rows = P.tables(buf, proj);
  console.log(`# ${path.basename(fileArg)}  size=${proj.size} used=0x${proj.usedLength.toString(16)}`);
  for (const r of rows) {
    const name = (r.name || r.table || '?').padEnd(16);
    const num = (k) => (r[k] == null ? '-' : typeof r[k] === 'number' ? '0x' + r[k].toString(16) : String(r[k]));
    console.log(`${name} page=${num('page')} append=${num('append')} counter=${num('counter')} code=${num('code')}`);
  }
  console.log('# 注：所有 .idx 页都是 0xFF 保留页——FPWIN 只写 .dat 侧，索引在打开/编译时重建');
}

function slots() {
  const buf = fs.readFileSync(fileArg);
  // 五个 401 字节表记录的描述符在 +0x111；.dat 侧的描述符才是有效指针
  const names = ['SCOBJ_TAB.dat', 'SCDECL_TAB.dat', 'SCCONT_TAB.dat', 'SCCOM_TAB.dat', 'SCCRL_TAB.dat'];
  const found = [];
  for (const n of names) {
    const nb = Buffer.from(n, 'latin1');
    let i = 0;
    while ((i = buf.indexOf(nb, i)) !== -1) {
      // 帧 tag 在名字前若干字节；描述符在帧 +0x111 = 名字起点 +0x111 - 0x12
      found.push({ name: n, nameOff: i, desc: i - 0x12 + 0x111 });
      i += 1;
    }
  }
  const hdr = ['+0x00 标记', '+0x04 0', '+0x08 标记', '+0x0C 页帧', '+0x10 追加偏移', '+0x14 id计数', '+0x18 次级', '+0x1C 表码'];
  console.log('表名'.padEnd(16) + hdr.map((h) => h.padStart(14)).join(''));
  for (const f of found) {
    const d = f.desc;
    if (d < 0 || d + 0x20 > buf.length) continue;
    const v = [0, 4, 8, 0xc, 0x10, 0x14, 0x18, 0x1c].map((o) => '0x' + buf.readUInt32LE(d + o).toString(16));
    console.log(f.name.padEnd(16) + v.map((x) => x.padStart(14)).join(''));
  }
}

function region() {
  const buf = fs.readFileSync(fileArg);
  const proj = P.parseProject(buf, { file: fileArg });
  console.log(`used=0x${proj.usedLength.toString(16)} size=${proj.size}`);
  const last = proj.records.slice().sort((x, y) => (x.offset + x.length) - (y.offset + y.length)).pop();
  console.log(`最后一条记录 @0x${last.offset.toString(16)} len=${last.length} → 真实结尾 0x${(last.offset + last.length).toString(16)}`);
  console.log(`usedLength 与之相差 ${proj.usedLength - (last.offset + last.length)} 字节 → 追加点须取 ceil(used/0x800)*0x800 = 0x${(Math.ceil(proj.usedLength / 0x800) * 0x800).toString(16)}`);
}

function hdrstats() {
  const dir = fileArg;
  const files = fs.readdirSync(dir).filter((f) => /\.pro$/i.test(f));
  const byd = new Map();
  let n = 0;
  for (const f of files) {
    let buf, proj;
    try { buf = fs.readFileSync(path.join(dir, f)); proj = P.parseProject(buf); } catch { continue; }
    for (const r of proj.records) {
      if (r.tag !== 'block' || r.kind === 'object') continue;
      const o = r.offset, len = buf.readUInt16LE(o + 2);
      if (len < 0x28) continue;
      const p06 = buf.readUInt32LE(o + 6);
      const k = p06 - len;
      byd.set(k, (byd.get(k) || 0) + 1);
      n++;
    }
  }
  console.log(`frames=${n}  (p06 - len) 分布：`);
  [...byd.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8).forEach(([k, v]) => console.log(`  ${k}: ${v}`));
}

function zextract() {
  const buf = fs.readFileSync(fileArg);
  const outDir = a1;
  fs.mkdirSync(outDir, { recursive: true });
  let n = 0;
  const rows = [];
  for (let i = 0; i < buf.length - 2; i++) {
    if (buf[i] !== 0x78) continue;
    if (((buf[i] << 8) | buf[i + 1]) % 31 !== 0) continue;
    let out;
    try { out = zlib.inflateSync(buf.subarray(i), { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { continue; }
    if (!out || out.length < 16) continue;
    const n2 = Math.min(out.length, 2000);
    let pairs = 0, zh = 0;
    for (let k = 0; k + 1 < n2; k += 2) { pairs++; if (out[k] !== 0 && out[k + 1] === 0) zh++; }
    const u16 = pairs > 0 && zh / pairs > 0.3;
    const name = `${String(i).padStart(7, '0')}_${out.length}_${u16 ? 'u16' : 'u8'}.txt`;
    fs.writeFileSync(path.join(outDir, name), out.toString(u16 ? 'utf16le' : 'utf8'), 'utf8');
    rows.push({ off: i, hex: '0x' + i.toString(16), size: out.length, enc: u16 ? 'u16' : 'u8', name });
    n++;
  }
  fs.writeFileSync(path.join(outDir, '_index.json'), JSON.stringify(rows, null, 1), 'utf8');
  console.log(`解出 ${n} 段 → ${outDir}`);
}

function poushape() {
  const buf = fs.readFileSync(fileArg);
  const proj = P.parseProject(buf, { file: fileArg });
  const contents = P.extractContents(buf, proj);
  const want = a1;
  const pous = proj.objects.filter((o) => o.type === 0x0f && (!want || o.name === want));
  for (const pou of pous) {
    const o = pou.offset, len = buf.readUInt16LE(o + 2);
    console.log(`\nPOU ${pou.name} id=${pou.id} parent=${pou.parent} @0x${o.toString(16)}`);
    console.log(`  frame len=${len} p06=${buf.readUInt32LE(o + 6)} prev=0x${buf.readUInt32LE(o + 0x0e).toString(16)}`
      + ` type=0x${buf.readUInt32LE(o + 0x1a).toString(16)} mtime=0x${buf.readUInt32LE(o + 0x1e).toString(16)}`);
    console.log(`  attrs +0x26..28 = ` + [...buf.subarray(o + 0x26, o + 0x29)].map((b) => b.toString(16).padStart(2, '0')).join(' '));
    for (const c of proj.objects.filter((x) => x.parent === pou.id)) {
      const cs = contents.filter((x) => x.ownerId === c.id);
      console.log(`  段 ${JSON.stringify(c.name)} id=${c.id} type=0x${c.type.toString(16)} @0x${c.offset.toString(16)} contents=${cs.length}`);
      for (const x of cs.slice(0, 6)) {
        console.log(`      @0x${x.frameOffset.toString(16)} kind=${x.kind} size=${x.size} ${x.text ? 'text' : 'bin'}`);
      }
      if (cs.length > 6) console.log(`      ... 另 ${cs.length - 6} 条`);
    }
  }
}

need(fileArg);
switch (cmd) {
  case 'hex': hex(); break;
  case 'tables': tables(); break;
  case 'slots': slots(); break;
  case 'region': region(); break;
  case 'hdrstats': hdrstats(); break;
  case 'zextract': zextract(); break;
  case 'poushape': poushape(); break;
  default:
    console.error('usage: node tools/pro-anatomy.js <hex|tables|slots|region|hdrstats|zextract|poushape> <file> [args]');
    process.exit(2);
}
