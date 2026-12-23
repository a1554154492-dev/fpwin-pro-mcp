# 「写入能力」说明（含素材来源与验证链）

本文件说明 `fpwin-mcp` 的 **`.pro` 写入能力**：能写什么、依据是什么、用什么素材验证、
以及本机上哪些既有材料参与了这条链路。

- 读写共用的引擎：`lib/proparse.js`（读）+ `lib/prowrite.js`（写）
- 入口：MCP 工具 `fpwin_pro_write`、CLI `tools/pro-write.js`
- 格式规范：`PRO-FORMAT.md`（§16 写入配方 / §17 未覆盖）

---

## 1. 上传内容逐项对位

写入能力是建立在既有上传内容之上的。每一项在本链路里的角色如下（✔ = 已纳入写入链路）：

### 代码

| 文件 | 原角色 | 在写入链路里的角色 |
|---|---|---|
| ✔ `server.js` | MCP stdio 服务 | 新增工具 `fpwin_pro_write`；**写逻辑已抽到 lib**，此处只做参数校验/落盘/回报 |
| ✔ `lib/proparse.js` | `.pro` 解析 | 写入的**定位器与验收器**：`parseProject` 找对象/帧、`extractContents` 给 owner 与 prev 链、`globalVarObjects`/`pous`/`pouSource`/`pouDeclarations`/`globalVariables` 用于回读比对 |
| — `lib/mewtocol.js` | MEWTOCOL 客户端（PLC 通讯） | **不在写入链路**：它面向 PLC 在线通讯，与 `.pro` 文件无关。写入不依赖、也不修改它 |
| ✔ `proparse-cli.js` | 转换/查询 CLI | 保持**只读**；写入走新入口 `tools/pro-write.js`，两者不混用 |
| **新增** `lib/prowrite.js` | — | 写入实现（帧构造 + 追加 + 原地替换 + 任务绑定 + 校验） |
| **新增** `tools/pro-write.js` | — | 写入 CLI（薄封装） |
| **新增** `tools/pro-anatomy.js` | — | 解剖/排查：`hex` `tables` `slots` `region` `hdrstats` `zextract` `poushape` |

### 文档与配置

| 文件 | 变更 |
|---|---|
| ✔ `PRO-FORMAT.md` | 新增 §16（写入配方、两个坑、帧头定稿值、已验证操作）、§17（未覆盖） |
| ✔ `README.md` | 新增「写入（write）」一节：op 表、入口、解剖工具、素材目录 |
| ✔ `mcp.example.json` | **无需改动**：它只是 MCP 客户端连接示例（command/args/env），不含工具清单；新工具由 `server.js` 的 `tools/list` 自动暴露 |
| **新增** `PRO-WRITE.md` | 本文件 |

### 测试与工具

| 文件 | 在写入链路里的角色 |
|---|---|
| ✔ `test/`（全部既有用例） | 回归基线：`node test/proparse.test.js` → **71/71 通过**，证明加写入没有影响读取路径 |
| **新增** `test/prowrite.test.js` | 写入用例 **10 组全过**：记录/帧字节布局、kind4 vs kind6 的 owner 位置、原地替换的成功与拒绝、任务设置帧往返、合成工程端到端、真实样本"纯追加"性质 |
| ✔ `tools/` 既有探针（`proscan.js` `zmap.js` `zextract.js` `objhdr.js` `symtab.js` …） | 逆向期的探针，继续作为只读诊断用；写入所需的定位能力已由 `pro-anatomy.js` 补齐 |
| ✔ `ideauto.ps1` | **验收链的 GUI 分支**：`-Mode open/compile/save/close` 可驱动 IDE 打开并保存工程；`-Mode import/export` 是"经 IDE 自带导入导出"的另一条写入路线（`HANDOFF` 里标注为旁支暂缓，未采纳） |
| ✔ `winui.ps1` / `keys.ps1` / `click.ps1` / `shot.ps1` | `ideauto.ps1` 的底层能力：窗口枚举、按键、点击、截图。用于判断"IDE 是否真的打开了工程/有没有弹错误框" |
| ✔ `probe32.ps1` | 32 位加载器探针，支撑 `fpwin_doctor` 的 PxMew 结论；写入链路里用于确认 IDE 能在无桌面环境跑起来（否则验收链不成立） |

### 写入对象与素材（非仓库文件）

| 材料 | 角色 |
|---|---|
| 模板工程（工程A / 工程B 的模板） | 正文与声明的来源；本地素材不随仓库分发 |
| 目标工程（工程A / 工程B 的副本） | 写入对象（只写副本） |
| 伴生 `.ini` / `.xml` | **UI 状态，非工程数据**，写入后不需同步 —— 见 §2 |
| `D:\FP7752\Samples\English` 28 个 `.pro` + `Mak\EmptyPrj.pro` | 回归语料：`28/28 尺寸合法、0 告警` |
| `fixtures/samples`（仓库内 14 个） | 用例数据源 |

---

## 2. 伴生 `.ini` / `.xml`：不需要同步

写入一个 `.pro` 后，同目录的 `.ini` / `.xml` **不需要重新生成**。实测内容：

`工程A.xml`（123 B，全文）：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<ProjectConfiguration CompactMode="1">
	<PaneContents/>
</ProjectConfiguration>
```

`工程A.ini`（842 B，节选）：
```ini
[FindReplaceSettings]
MatchCase=0
MatchWholeWord=1
FindText=G_示例变量
[FindReplacePreviousSearchTerms]
0=G_示例变量
```

结论：`xml` 只存窗口/面板布局（`PaneContents`），`ini` 只存查找替换对话框的历史与选项
（工程B 的 `.ini` 同理，`FindText=X1D`）。两者都**不含任何工程内容**，IDE 打开时会自行重写。
所以 `fpwin_pro_write` 只写 `.pro`，不碰伴生文件。

> 反过来也要注意：**不要**用伴生文件判断工程是否被改动 —— 它们的 mtime 会随 IDE 打开而变，
> 与 `.pro` 是否被写入无关。

---

## 3. 写入能力

`lib/prowrite.js` 提供两个层次：帧级原语（`varRecord` / `contentFrame` / `objectFrame` /
`writeFrames` / `replaceContentInPlace`）和语义级操作（下表）。

| op | 作用 | 帧级动作 |
|---|---|---|
| `add_global_vars` | 追加全局变量；`preset:"scan"` 即通用扫码流程那 7 个 | 追加 kind 4 内容帧，owner = 全局变量表 |
| `add_program` | 新建 PROGRAM：对象帧 + `头`(0x0B) + `主体`(0x1A) | 追加 3 个对象帧 + N 条声明（kind 4）+ 1 条正文（kind 6） |
| `copy_program_from` | 从另一个 `.pro` 抄 POU 正文（声明可用 `decls` 覆盖） | 读源工程 → 同上 |
| `add_task_binding` | 把 PROGRAM 绑到任务 | 追加 kind 4 绑定帧 + **原地改写**任务设置帧的 `count`/`ids` |
| `set_pou_text` | 原地替换 POU 正文 | **原地**替换 kind 6 帧载荷（要求放得进帧内余量） |
| `replaceContentInPlace` | 通用原地替换原语 | 校验 `zOff + compLen ≤ frame.len`，更新 `+0x06`/`+0x1E`/`+0x20` |

调用方式见 `README.md` 的「写入」一节。

---

## 4. 验证链

一次写入要过三道：

### 4.1 解析器回读（`lib/proparse.js`）

`validate()` 返回 `size / 是否 0x800 倍数 / usedLength / records / objects / pous / globals / warnings`。
任何一步写错，`warnings` 或对象数会立刻异常。

### 4.2 IDE 本体打开并重写（`create_snapshot_from_file_project`）

```
fpwin_snapshot  →  复制到工作目录 → IDE 打开 → 转换/重写 → 回报 dialogs[]
```
判据：**`dialogs` 必须为空**。之后再用解析器读一遍 IDE 重写出来的文件，
确认新增的对象/正文/声明/绑定仍然存在 —— 这一步才说明 IDE 真正接受了这些帧，而不只是"没崩"。

### 4.3 回归：全样本不退化

写入库的 `validate()` 对 `D:\FP7752\Samples\English`（28 个样本）与 `D:\FP7752\Mak\EmptyPrj.pro` 跑一遍：

```
样本数=28 | 尺寸合法=28 | 有告警=0
```

即：加入写入能力没有影响既有读取路径，28/28 全部干净。

### 4.4 已验证的三次写入

| 写入内容 | 解析器 | IDE 重写后 |
|---|---|---|
| +7 全局变量 | globals 31→38 | 仍 38，字段 7/7 正确 |
| +`扫码流程`（对象/声明/正文） | objects 52→55，正文 7400 字符逐字节一致 | 仍 2 POU，正文 7400 字符，4 条 `VAR` 声明可读 |
| +任务绑定 `Programs` | `binding ids: 144=主程序A  321=扫码流程` | 绑定仍在 |
| `set_pou_text` 原地改写 | 2136→2158 字符，帧余量剩 3 字节 | — |

---

## 5. 未覆盖

| 项 | 原因 |
|---|---|
| 工程B 的 SFC 图（新增步/转移） | `0x08` 段是 `0x467312AA` 魔数 + 连线表 + 22 字节尾的二进制元素流；`PRO-FORMAT.md` §5.7 已解出读法，但**没有任何"写过还能读"的样本**，不做无验证的写入 |
| 正文帧放不下时的"追加第二正文块" | `lib/prowrite.js` 里有 `replaceObjectTextGrow` 试过：把新正文作为同一段的第二个 kind 6 块追加、旧块清空。IDE 能打开能重写、解析器读回正确，但**无法证明 IDE 一定按顺序拼接多块正文**（工程里没有这种样本），只读第一块就会把 POU 变空 → 不作为默认路径，实操改用"新 POU 内多画网络"或 IDE 手工改 |
| DUT（`TYPE…END_TYPE`）写入 | 字段记录布局已解（§5.4，84/84 验证），但未实现 op；用 `add_program` 的同类原语可直接扩展 |
| 7.7 版方言（`FC FC` 帧） | 写入器目前只产出 7.5 的 `FA FA` 帧；目标工程是 7.5，够用 |
| 表目录（`.dat` 描述符的 append/counter） | 写入后不更新，实测 IDE 打开会重建/纠正；`.idx` 本就是空页 |

---

## 6. 2026-11-24 实际落盘任务里暴露并修掉的两个坑

写某产线工程时（目标：工程A副本、工程B副本）抓到两处会导致
"IDE 不报错但语义错"的问题，已修：

1. **对象帧属性三元组取错字节**。`+0x26..+0x28` 是 3 字节属性，`+0x29` 是名字长度。旧实现把
   "含名字长度的 4 字节窗口的后 3 字节"当属性，结果新建 POU 的本体段写成 `0x1a`（ST）而不是 `0x06`（LD），
   正文却是 `BODY…` 梯形图文本。正确值（对照样例 `Alarm system with FP addresses.pro` 与目标工程）：
   PROGRAM `00 0c 26`、头 `00 00 26`、LD 本体 `00 00 06`、ST 本体 `00 20 06`。
2. **新对象 id 撞上孤儿内容帧的 owner 号**。目标工程A里有 144 个内容帧的 `ownerId` 已不对应任何对象
   （例如 owner=224）。旧实现用 `max(对象 id)+1`，新 POU 拿到 222/223/224，直接把残留帧算到了自己名下。
   现在 `ctx().objectId` 取 `max(最大对象 id, 最大 owner 号) + 1`。

另外补一条格式事实：**ST 正文载荷带 `u32 字符数` 前缀**（+ 0/4 字节 NUL 填充），LD 正文是直接
`BODY…END_BODY` 文本。`addProgram` 现在按正文首行是否 `BODY` 自动选段类型/属性并补前缀。
