// lib/prowrite.js —— FPWIN Pro 7 .pro 写入原语（与 lib/proparse.js 配套：读用它，写用这里）
//
// 已验证（2026-11-24）：
//   1) addGlobalVars  —— 追加 7 个全局变量 → 解析器 globals 31→38、IDE 打开重存后仍 38
//   2) addProgram     —— 新建 PROGRAM（对象帧 + 头/主体 段 + 局部声明 + 正文）
//                        → objects 52→55、正文回读 7400 字符与源逐字节一致、IDE 打开重存后仍在
//
// 原理：.pro 是 0x800 页对齐的 SC 容器，帧链自 0x800 起连续排列，usedLength 之后全是 0xFF。
// 新增记录 = 在「下一个 0x800 页边界」覆盖写入新帧 + 更新 usedLength(u32@0x08)，
// 已有字节一个都不移动。.idx 侧永远是空保留页（IDE 打开时重建），无需处理。
//
// 两个实测坑（详见 PRO-FORMAT.md §16）：
//   * usedLength 常比最后一条记录的真实结尾少 1~2 字节 —— 直接覆盖会毁掉末条记录，故必须落到页边界。
//   * kind 4 的 owner 在 +0x16、kind 6 的 owner 在 +0x12；写错会挂到不存在的对象 id 上。
const fs = require('fs');
const zlib = require('zlib');
const P = require('./proparse');

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n >>> 0); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const wstr = (s) => {
  const b = Buffer.alloc(4 + s.length * 2);
  b.writeUInt32LE(s.length, 0);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), 4 + i * 2);
  return b;
};

/** 一条变量声明记录：nameLen + name + typeRef(-1) + flags + 空注释槽 + type + init + [addr] + scope */
function varRecord({ name, type, init = '', addr = null, scope = 'VAR_GLOBAL' }) {
  const parts = [u32(name.length), Buffer.from(name, 'utf16le'), u32(0xffffffff), u16(0), u32(0), wstr(type), wstr(init)];
  if (addr != null) parts.push(wstr(addr));
  parts.push(wstr(scope));
  return Buffer.concat(parts);
}

/**
 * 内容帧。
 * kind 4：二进制记录，帧头 0x24，zlib@+0x24，+0x12=记录id，+0x16=owner，+0x1A=0x33，+0x1E=0x240，+0x20=u32 解压长度
 * kind 6：文本内容，帧头 0x22，zlib@+0x22，+0x12=owner，+0x16=0，+0x1A=0xFFFFFE99，+0x1E=u16 解压长度
 */
function contentFrame({ kind, ownerId, recordId, prev, payload, subtype }) {
  const comp = zlib.deflateSync(payload, { level: 6 });
  const zOff = kind === 6 ? 0x22 : 0x24;
  const len = zOff + comp.length;
  const h = Buffer.alloc(zOff);
  h.writeUInt16LE(0xfafa, 0);
  h.writeUInt16LE(len, 2);
  h.writeUInt16LE(0, 4);
  h.writeUInt32LE(len - 18, 6);      // 紧排帧实测恒为 len-18
  h.writeUInt32LE(kind, 0x0a);
  h.writeUInt32LE(prev, 0x0e);
  if (kind === 6) {
    h.writeUInt32LE(ownerId, 0x12);
    h.writeUInt32LE(0, 0x16);
    h.writeUInt32LE(0xfffffe99, 0x1a);
    h.writeUInt16LE(payload.length > 0xffff ? 0xffff : payload.length, 0x1e);
    h.writeUInt16LE(0, 0x20);
  } else {
    h.writeUInt32LE(recordId, 0x12);
    h.writeUInt32LE(ownerId, 0x16);
    h.writeUInt32LE(subtype == null ? 0x33 : subtype, 0x1a);
    h.writeUInt16LE(0x0240, 0x1e);
    h.writeUInt32LE(payload.length, 0x20);
  }
  return Buffer.concat([h, comp]);
}

/** 对象帧：+0x12 id / +0x16 parent / +0x1A type / +0x1E mtime / +0x29 名字长度 / +0x2D 名字 */
function objectFrame({ prev, id, parent, type, name, attr3, mtime }) {
  const len = 0x2d + name.length * 2;
  const h = Buffer.alloc(len);
  h.writeUInt16LE(0xfafa, 0);
  h.writeUInt16LE(len, 2);
  h.writeUInt16LE(0, 4);
  h.writeUInt32LE(len - 18, 6);
  h.writeUInt32LE(2, 0x0a);
  h.writeUInt32LE(prev, 0x0e);
  h.writeUInt32LE(id, 0x12);
  h.writeUInt32LE(parent, 0x16);
  h.writeUInt32LE(type, 0x1a);
  h.writeUInt32LE(mtime, 0x1e);
  h.writeUInt32LE(0, 0x22);
  h[0x26] = attr3[0]; h[0x27] = attr3[1]; h[0x28] = attr3[2];
  h[0x29] = name.length;
  h.writeUInt16LE(0, 0x2a);
  h[0x2c] = 0;
  Buffer.from(name, 'utf16le').copy(h, 0x2d);
  return h;
}

// 实测属性三元组（+0x26..+0x28）。三者都取自对象帧 +0x26 起的前三字节，
// 第四字节是名字长度（由 objectFrame 单独写）。样本核对：
//   PROGRAM   00 0c 26（某工程主程序 / 样例 Alarm_LD 一致）
//   Kopf/头    00 00 26（目标工程）
//   本体 LD    00 00 06（样例 Alarm_LD，对象 type=0x06）
//   本体 ST    00 20 06（某工程 IOU/主程序，对象 type=0x1a）
const ATTR = { program: [0x00, 0x0c, 0x26], kopf: [0x00, 0x00, 0x26], body: [0x00, 0x00, 0x06], bodySt: [0x00, 0x20, 0x06] };
const TYPE = { program: 0x0f, kopf: 0x0b, body: 0x06, bodySt: 0x1a };

/** 收集写入上下文：追加点、prev 链、id 计数器、mtime */
function ctx(buf) {
  const proj = P.parseProject(buf);
  const cs = P.extractContents(buf, proj).sort((a, b) => a.frameOffset - b.frameOffset);
  const objs = proj.objects.slice().sort((a, b) => a.offset - b.offset);
  return {
    proj,
    contents: cs,
    prevContent: cs.length ? cs[cs.length - 1].frameOffset : 0,
    prevObject: objs.length ? objs[objs.length - 1].offset : 0,
    recordId: cs.reduce((m, c) => Math.max(m, c.recordId || 0), 0) + 1,
    // 对象 id 必须避开"孤儿"内容帧的 owner 号：解析器只认 ownerId，撞号会让
    // 旧的残留帧被算到新对象头上（本工程 front 里存在 owner=224 的残留帧）。
    objectId: Math.max(
      Math.max(...proj.objects.map((o) => o.id)),
      cs.reduce((m, c) => Math.max(m, c.ownerId || 0), 0),
    ) + 1,
    mtime: Math.floor(Date.now() / 1000),
    appendAt: Math.ceil(proj.usedLength / 0x800) * 0x800,
  };
}

/** 把帧写进尾部（覆盖 0xFF 填充区），必要时按 0x800 块扩容 */
function writeFrames(buf, frames, appendAt) {
  const add = Buffer.concat(frames);
  const need = appendAt + add.length;
  const total = Math.max(buf.length, Math.ceil(need / 0x800) * 0x800);
  const out = Buffer.alloc(total, 0xff);
  buf.copy(out, 0);
  out.writeUInt32LE(total - 1, 0);
  add.copy(out, appendAt);
  out.writeUInt32LE(need, 8);
  return { out, appendedBytes: add.length, usedLength: need, size: total };
}

/** 追加全局变量（已验证） */
function addGlobalVars(buf, vars) {
  const c = ctx(buf);
  const ownerId = P.globalVarObjects(c.proj)[0].id;
  let p = c.prevContent, at = c.appendAt, rid = c.recordId;
  const frames = vars.map((v) => {
    const fr = contentFrame({ kind: 4, ownerId, recordId: rid++, prev: p, payload: varRecord({ ...v, scope: 'VAR_GLOBAL' }), subtype: 0x33 });
    p = at; at += fr.length;
    return fr;
  });
  return writeFrames(buf, frames, c.appendAt);
}

/** 新建 PROGRAM（已验证）。decls: [{name,type,init,addr,scope}]；body: 文本（LD 的 BODY…END_BODY 或 ST） */
function addProgram(buf, { name, decls = [], body, mtime, parent }) {
  const c = ctx(buf);
  const idPou = c.objectId, idKopf = idPou + 1, idBody = idPou + 2;
  const ts = mtime || c.mtime;
  const pouFolder = parent != null ? parent : (c.proj.objects.find((o) => o.name === 'POU' && o.type === 0x04) || {}).id;
  if (pouFolder == null) throw new Error('找不到 POU 文件夹对象（type 0x04）');
  // 语言判定：LD/FBD 正文以 "BODY" 开头；ST 正文是纯语句文本
  const isLd = typeof body === 'string' && /^\s*BODY\b/.test(body);
  const bodyType = isLd ? TYPE.body : TYPE.bodySt;
  const bodyAttr = isLd ? ATTR.body : ATTR.bodySt;
  let at = c.appendAt;
  const frames = [];

  let prevObj = c.prevObject;
  for (const spec of [
    { id: idPou, parent: pouFolder, type: TYPE.program, nm: name, attr: ATTR.program },
    { id: idKopf, parent: idPou, type: TYPE.kopf, nm: '头', attr: ATTR.kopf },
    { id: idBody, parent: idPou, type: bodyType, nm: isLd ? '本体' : '主体', attr: bodyAttr },
  ]) {
    const fr = objectFrame({ prev: prevObj, id: spec.id, parent: spec.parent, type: spec.type, name: spec.nm, attr3: spec.attr, mtime: ts });
    frames.push(fr);
    prevObj = at; at += fr.length;
  }

  let prevC = c.prevContent, rid = c.recordId;
  for (const d of decls) {
    const fr = contentFrame({ kind: 4, ownerId: idKopf, recordId: rid++, prev: prevC, payload: varRecord(d), subtype: 0x33 });
    frames.push(fr);
    prevC = at; at += fr.length;
  }
  if (body != null) {
    const payload = isLd
      ? Buffer.from(body, 'utf16le')
      : Buffer.concat([u32(body.length), Buffer.from(body, 'utf16le'), Buffer.alloc(4)]);
    const fr = contentFrame({ kind: 6, ownerId: idBody, recordId: rid++, prev: prevC, payload, subtype: 0x33 });
    frames.push(fr);
    prevC = at; at += fr.length;
  }

  const res = writeFrames(buf, frames, c.appendAt);
  return { ...res, ids: { pou: idPou, kopf: idKopf, body: idBody }, language: isLd ? 'LD' : 'ST' };
}

/**
 * 按 ops 依次应用写入。server.js 的 fpwin_pro_write 与 tools/pro-write.js 共用这一份实现。
 * ops：
 *   {op:'add_global_vars', vars:[...]} 或 {op:'add_global_vars', preset:'scan'}
 *   {op:'add_program', name, decls, body, parent?}
 *   {op:'copy_program_from', from, name, decls?}   从另一个 .pro 抄正文（声明可用 decls 覆盖）
 */
function applyOps(buf, ops) {
  const steps = [];
  let cur = buf;
  for (const op of ops) {
    if (op.op === 'add_global_vars') {
      const vars = (op.vars && op.vars.length)
        ? op.vars
        : (op.preset === 'scan' ? SCAN_GLOBALS : null);
      if (!vars) throw new Error('add_global_vars: 需要 vars 或 preset:"scan"');
      const r = addGlobalVars(cur, vars);
      cur = r.out;
      steps.push({ op: op.op, vars: vars.map((v) => v.name), appendedBytes: r.appendedBytes, usedLength: r.usedLength });
    } else if (op.op === 'add_program') {
      if (!op.name) throw new Error('add_program: 需要 name');
      const r = addProgram(cur, { name: op.name, decls: op.decls || [], body: op.body, parent: op.parent });
      cur = r.out;
      steps.push({ op: op.op, name: op.name, declCount: (op.decls || []).length, ids: r.ids, appendedBytes: r.appendedBytes });
    } else if (op.op === 'copy_program_from') {
      if (!op.from || !op.name) throw new Error('copy_program_from: 需要 from 与 name');
      const fromAbs = require('path').resolve(op.from);
      if (!fs.existsSync(fromAbs)) throw new Error(`from not found: ${fromAbs}`);
      const srcBuf = fs.readFileSync(fromAbs);
      const srcProj = P.parseProject(srcBuf, { file: fromAbs });
      const srcContents = P.extractContents(srcBuf, srcProj);
      const srcPou = P.pous(srcProj).find((p) => p.name === op.name);
      if (!srcPou) throw new Error(`源工程里没有 POU: ${op.name}`);
      const body = op.body != null ? op.body : P.pouSource(srcProj, srcContents, srcPou).text;
      if (body == null) throw new Error(`源 POU 没有文本正文（可能是 SFC 图）: ${op.name}`);
      let decls = op.decls;
      if (!decls) {
        const d = P.pouDeclarations(srcProj, srcContents, srcPou);
        decls = ((d && d.variables) || [])
          .filter((v) => v.scope === 'VAR' || v.scope === 'VAR_RETAIN' || v.scope === 'VAR_STAT')
          .map((v) => ({ name: v.name, type: v.typeName, init: v.initialValue ?? '', scope: v.scope }));
      }
      const r = addProgram(cur, { name: op.name, decls, body, parent: op.parent });
      cur = r.out;
      steps.push({ op: op.op, name: op.name, from: fromAbs, bodyChars: body.length, declCount: decls.length, ids: r.ids, appendedBytes: r.appendedBytes });
    } else if (op.op === 'add_task_binding') {
      if (!op.task || !op.program) throw new Error('add_task_binding: 需要 task 与 program');
      const r = addTaskBinding(cur, op.task, op.program);
      cur = r.out;
      steps.push({ op: op.op, task: r.task, program: r.program, bindingRecordId: r.bindingRecordId, settingsSlackLeft: r.settingsSlackLeft, appendedBytes: r.appendedBytes });
    } else if (op.op === 'set_object_text') {
      if (!op.name || typeof op.text !== 'string') throw new Error('set_object_text: 需要 name 与 text');
      const r = setObjectText(cur, op.name, op.text);
      cur = r.out;
      steps.push({ op: op.op, name: op.name, objectId: r.objectId, oldChars: r.oldChars, newChars: r.newChars, slackLeft: r.slackLeft });
    } else if (op.op === 'grow_object_text') {
      if (!op.name || typeof op.text !== 'string') throw new Error('grow_object_text: 需要 name 与 text');
      const r = replaceObjectTextGrow(cur, op.name, op.text);
      cur = r.out;
      steps.push({ op: op.op, name: op.name, objectId: r.objectId, oldChars: r.oldChars, newChars: r.newChars, appendedBytes: r.appendedBytes, newFrameRecordId: r.newFrameRecordId });
    } else if (op.op === 'set_pou_text') {
      if (!op.pou || typeof op.text !== 'string') throw new Error('set_pou_text: 需要 pou 与 text');
      const r = setPouText(cur, op.pou, op.text);
      cur = r.out;
      steps.push({ op: op.op, pou: op.pou, oldChars: r.oldChars, newChars: r.newChars, frameOffset: r.frameOffset, slackLeft: r.slackLeft, frameLen: r.len });
    } else {
      throw new Error(`unknown op: ${op.op}（支持 add_global_vars / add_program / copy_program_from / add_task_binding / set_pou_text）`);
    }
  }
  return { buf: cur, steps };
}

/** 回读校验：结构、POU 列表、全局变量数、告警 */
function validate(buf) {
  const proj = P.parseProject(buf);
  const cs = P.extractContents(buf, proj);
  const gv = P.globalVariables(proj, cs);
  return {
    size: proj.size,
    sizeMultipleOf0x800: proj.size % 0x800 === 0,
    usedLength: proj.usedLength,
    records: proj.records.length,
    objects: proj.objects.length,
    pous: proj.objects.filter((o) => o.type === 0x0f).map((o) => o.name),
    globals: gv && Array.isArray(gv.variables) ? gv.variables.length : null,
    warnings: proj.warnings || [],
  };
}

// ---------------------------------------------------------------- 原地替换（不移动任何字节）
/**
 * 用新载荷原地替换一个内容帧。要求新压缩体放得进该帧已分配的 len 内
 * （页填充帧通常有余量；紧排帧没有余量，会抛错）。
 * 更新 +0x02 之外的：+0x06 (p06 = zOff+compLen)、+0x1E/+0x20（解压长度）。len 保持不变。
 */
function replaceContentInPlace(buf, frameOffset, newPayload) {
  const o = frameOffset;
  if (buf.readUInt16LE(o) !== 0xfafa) throw new Error('not a FA FA frame @0x' + o.toString(16));
  const len = buf.readUInt16LE(o + 2);
  const kind = buf.readUInt32LE(o + 0x0a);
  const zOff = kind === 6 ? 0x22 : 0x24;
  const comp = zlib.deflateSync(newPayload, { level: 6 });
  const need = zOff + comp.length;
  if (need > len) {
    throw new Error(`原地替换放不下：帧 len=${len}，需要 ${need}（多 ${need - len} 字节）。`
      + '该帧没有余量；只能改用其它安置方式。');
  }
  const out = Buffer.from(buf);
  comp.copy(out, o + zOff);
  out.fill(0x00, o + zOff + comp.length, o + len);   // 余量清零（读取端按 zlib 自身结束符）
  out.writeUInt32LE(need - 18, o + 6);
  if (kind === 6) out.writeUInt16LE(newPayload.length > 0xffff ? 0xffff : newPayload.length, o + 0x1e);
  else out.writeUInt32LE(newPayload.length, o + 0x20);
  return { out, kind, len, used: need, slackLeft: len - need };
}

/** 按对象名原地替换正文（PROGRAM / SFC 动作 / 转移 都能用）
 *  不依赖 contents[].text —— 解析器的文本启发式只把 ASCII 记为可打印，
 *  纯中文的 ST 正文会被判成 null；这里直接按 UTF-16LE 解码 payload。 */
function setObjectText(buf, objectName, text) {
  const proj = P.parseProject(buf);
  const cs = P.extractContents(buf, proj);
  const obj = proj.objects.find((o) => o.name === objectName);
  if (!obj) throw new Error('找不到对象: ' + objectName);
  const ids = new Set([obj.id, ...proj.objects.filter((o) => o.parent === obj.id).map((o) => o.id)]);
  const chunk = cs
    .filter((c) => ids.has(c.ownerId) && c.kind === 6 && c.size > 0)
    .sort((a, b) => b.size - a.size)[0];
  if (!chunk) throw new Error('该对象没有 kind 6 正文帧: ' + objectName);

  // 正文载荷有两种布局：
  //   ST/IL 等：u32 字符数 + UTF-16 正文 + 0/4 字节 NUL 填充
  //   LD/FBD  ：直接 "BODY … END_BODY" 文本（无长度前缀）
  // 识别方式：首 4 字节当作字符数能整除剩余字节数，即视为带前缀。
  const d = chunk.data;
  const n0 = d.length >= 8 ? d.readUInt32LE(0) : -1;
  const pad = d.length - 4 - n0 * 2;
  const hasCount = n0 >= 0 && (pad === 0 || pad === 4);

  let payload;
  let oldChars;
  if (hasCount) {
    oldChars = n0;
    const head = Buffer.alloc(4); head.writeUInt32LE(text.length, 0);
    payload = Buffer.concat([head, Buffer.from(text, 'utf16le'), Buffer.alloc(pad)]);
  } else {
    oldChars = d.toString('utf16le').replace(/\u0000+$/, '').length;
    payload = Buffer.from(text, 'utf16le');
  }
  const r = replaceContentInPlace(buf, chunk.frameOffset, payload);
  return { ...r, frameOffset: chunk.frameOffset, oldChars, newChars: text.length, objectId: obj.id, counted: hasCount };
}

/** 兼容旧名：PROGRAM 正文替换 */
function setPouText(buf, pouName, text) {
  return setObjectText(buf, pouName, text);
}

/**
 * 正文放不进原帧时的"追加式替换"：在文件尾部追加一条属于同一段（owner 相同）的
 * kind 6 正文帧，再把原帧载荷缩成空。读取端按 owner 聚合该对象的全部正文块，
 * 空块 + 新块 = 新正文，因此语义等价，且**不移动任何已有帧**。
 * 是否被 IDE 接受要用 create_snapshot_from_file_project 验收。
 */
function replaceObjectTextGrow(buf, objectName, text) {
  const proj = P.parseProject(buf);
  const cs = P.extractContents(buf, proj);
  const obj = proj.objects.find((o) => o.name === objectName);
  if (!obj) throw new Error('找不到对象: ' + objectName);
  const ids = new Set([obj.id, ...proj.objects.filter((o) => o.parent === obj.id).map((o) => o.id)]);
  const chunk = cs
    .filter((c) => ids.has(c.ownerId) && c.kind === 6 && c.size > 0)
    .sort((a, b) => b.size - a.size)[0];
  if (!chunk) throw new Error('该对象没有 kind 6 正文帧: ' + objectName);

  const d = chunk.data;
  const n0 = d.length >= 8 ? d.readUInt32LE(0) : -1;
  const pad = d.length - 4 - n0 * 2;
  const hasCount = n0 >= 0 && (pad === 0 || pad === 4);
  const payloadFor = (s) => {
    if (!hasCount) return Buffer.from(s, 'utf16le');
    const head = Buffer.alloc(4); head.writeUInt32LE(s.length, 0);
    return Buffer.concat([head, Buffer.from(s, 'utf16le'), Buffer.alloc(pad)]);
  };

  const c = ctx(buf);
  const fr = contentFrame({
    kind: 6, ownerId: chunk.ownerId, recordId: c.recordId,
    prev: c.prevContent, payload: payloadFor(text), subtype: 0x33,
  });
  const appended = writeFrames(buf, [fr], c.appendAt);
  const empty = replaceContentInPlace(appended.out, chunk.frameOffset, payloadFor(''));
  return {
    out: empty.out, objectId: obj.id, ownerId: chunk.ownerId, newFrameRecordId: c.recordId,
    oldChars: hasCount ? n0 : d.toString('utf16le').length, newChars: text.length,
    appendedBytes: appended.appendedBytes, oldFrameSlackAfter: empty.slackLeft, counted: hasCount,
  };
}


// ---------------------------------------------------------------- 任务绑定
/** 解析任务设置帧载荷：sentinel + [SINGLE, INTERVAL, PRIORITY] + sentinel + count + ids + 固定尾 */
function parseTaskSettings(data) {
  let p = 0;
  const u = () => { const v = data.readUInt32LE(p); p += 4; return v; };
  const s = () => { const n = u(); const t = n > 4096 ? '' : data.subarray(p, p + n * 2).toString('utf16le'); p += Math.min(n, 4096) * 2; return t; };
  const sentinel = u();
  const single = s();
  const interval = s();
  const priority = s();
  const sentinel2 = u();
  const count = u();
  const ids = [];
  for (let i = 0; i < count && i < 512; i++) ids.push(u());
  return { payload: data, single, interval, priority, count, ids, tailOffset: p, sentinel, sentinel2 };
}

/** 把已有 PROGRAM 绑定到某任务（追加 kind 4 绑定帧 + 原地改写任务设置帧的 id 列表） */
function addTaskBinding(buf, taskName, programName) {
  const proj = P.parseProject(buf);
  const cs = P.extractContents(buf, proj).sort((a, b) => a.frameOffset - b.frameOffset);
  const prog = P.pous(proj).find((p) => p.name === programName);
  if (!prog) throw new Error('找不到 PROGRAM: ' + programName);
  const tasksFolder = proj.objects.find((o) => o.type === 0x12);
  if (!tasksFolder) throw new Error('找不到任务文件夹（type 0x12）');
  const task = proj.objects.find((o) => o.parent === tasksFolder.id && o.name === taskName);
  if (!task) throw new Error('找不到任务: ' + taskName);

  const own = cs.filter((c) => c.ownerId === task.id);
  const settings = own.find((c) => c.kind === 6 && c.size > 8);
  if (!settings) throw new Error('任务没有设置帧: ' + taskName);
  const st = parseTaskSettings(settings.data);
  // 重复绑定检查：直接比对已有 kind 4 绑定帧里的名字
  for (const c of own) {
    if (c.kind !== 4 || c.size < 8) continue;
    const n = c.data.readUInt32LE(0);
    if (n > 0 && n < 256 && c.data.subarray(4, 4 + n * 2).toString('utf16le') === programName) {
      throw new Error(`已经把 ${programName} 绑定到 ${taskName} 了`);
    }
  }

  // 1) 追加 kind 4 绑定帧（载荷：nameLen + UTF-16 名 + 0xFFFFFFFF + 6 字节 0）
  const nameLen = programName.length;
  const payload = Buffer.alloc(4 + nameLen * 2 + 4 + 6);
  payload.writeUInt32LE(nameLen, 0);
  for (let i = 0; i < nameLen; i++) payload.writeUInt16LE(programName.charCodeAt(i), 4 + i * 2);
  payload.writeUInt32LE(0xffffffff, 4 + nameLen * 2);

  const ctx0 = ctx(buf);
  const newRecId = ctx0.recordId;
  const fr = contentFrame({ kind: 4, ownerId: task.id, recordId: newRecId, prev: ctx0.prevContent, payload, subtype: 0x33 });
  const appended = writeFrames(buf, [fr], ctx0.appendAt);
  const withBinding = appended.out;

  // 2) 原地改写设置帧：count+1 并在 ids 之后追加新 id；固定尾原样保留
  //    count 字段位于 tailOffset - ids.length*4 - 4（不能用 tailOffset-4，那是最后一个 id）
  const countOffset = st.tailOffset - st.ids.length * 4 - 4;
  const head = st.payload.subarray(0, countOffset);
  const idsBuf = st.payload.subarray(countOffset + 4, st.tailOffset);
  const tail = st.payload.subarray(st.tailOffset);
  const newPayload = Buffer.concat([head, u32(st.ids.length + 1), idsBuf, u32(newRecId), tail]);
  const rep = replaceContentInPlace(withBinding, settings.frameOffset, newPayload);

  return {
    out: rep.out,
    task: taskName,
    program: programName,
    bindingRecordId: newRecId,
    settingsSlackLeft: rep.slackLeft,
    appendedBytes: appended.appendedBytes,
  };
}

// 通用扫码流程用到的 7 个全局变量（preset:"scan"）
const SCAN_GLOBALS = [
  { name: 'Auto_触发扫码', type: 'BOOL', init: 'false' },
  { name: 'G发送数组', type: 'ARRAY [0..15] OF WORD', init: '[16(0)]' },
  { name: 'G接收数组', type: 'ARRAY [0..44] OF WORD', init: '[45(0)]', addr: '%MW5.2020' },
  { name: 'G清零数组', type: 'ARRAY [0..44] OF WORD', init: '[45(0)]' },
  { name: 'TP_LINK_扫码', type: 'BOOL', init: 'FALSE' },
  { name: 'ALM_扫码失败', type: 'BOOL', init: 'FALSE' },
  { name: 'G_扫码成功', type: 'BOOL', init: 'FALSE' },
];

module.exports = {
  varRecord, contentFrame, objectFrame, addGlobalVars, addProgram, applyOps, validate,
  ctx, writeFrames, ATTR, TYPE, SCAN_GLOBALS,
  replaceContentInPlace, setPouText, setObjectText, replaceObjectTextGrow, parseTaskSettings, addTaskBinding,
};
