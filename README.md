# FPWIN Pro MCP server

Unofficial Model Context Protocol server and **offline `.pro` parser** for
**Panasonic Control FPWIN Pro 7** (v7.5.2.0, the CoDeSys‑2.3‑derived Panasonic IDE).

FPWIN Pro ships **no scripting, COM or documented batch API** — nothing is registered in
`HKLM\Classes`, and the IDE is a plain 32‑bit MFC application. This project was built by
reverse engineering the local installation (PE imports/exports, string corpora over the 92
shipped binaries, `.pro` container scans, minidumps and black‑box runs) and exposes the
result in two forms:

- **An MCP server** — an agent can inspect the installation, drive the real IDE window,
  run the verified snapshot/batch paths, and ask for project structure in one call.
- **A standalone parser/CLI** — decode a `.pro` file with no IDE at all: object tree, POU
  source text, variable declarations, DUT fields, global variables, task bindings and SFC
  charts (see [PRO-FORMAT.md](PRO-FORMAT.md) for the byte-level notes).

| | |
|---|---|
| Transport | MCP **stdio**, newline‑delimited JSON‑RPC 2.0 |
| Runtime | Node.js ≥ 18, **zero npm dependencies** |
| Platform | Windows (Win32 window automation + the shipped 32‑bit IDE) |
| Inputs | `.pro` (SC container), `.asc` (CoDeSys ASCII export, two dialects) |
| Verified on | FPWIN Pro 7.5.2.0 — 27 shipped `.pro`/`.asc` pairs, 42 containers, 0 parse errors |

```
fpwin-mcp/
├─ server.js        MCP server (single file, no deps)
├─ lib/proparse.js  .pro container/object/declaration/SFC decoder
├─ lib/mewtocol.js  MEWTOCOL‑COM / MEWNET client
├─ proparse-cli.js  standalone CLI (JSON, bodies, coverage)
├─ PRO-FORMAT.md    reverse-engineered format notes
├─ test/            protocol, parser and sample-pair assertions
└─ tools/           probes used to derive the format
```

> **Not affiliated with Panasonic.** This is an interoperability project derived from
> observed behaviour; [PRO-FORMAT.md](PRO-FORMAT.md) documents observations, not vendor
> specification. Panasonic sample projects are not redistributed — see
> [fixtures/README.md](fixtures/README.md).

## What the reverse engineering established

Evidence gathered with REA (PE import/export readers, string corpus over all 92 binaries,
minidump parsing) plus black‑box execution of the IDE.

| Finding | Evidence |
|---|---|
| `fpwinpro.exe` is a 51 KB 32‑bit MFC bootstrap that imports only `CSCApp` ctor/dtor from `sc_app.dll` + `RegisterWindowMessageW` (single‑instance IPC). | `inspect_pe_imports` on `Mak\fpwinpro.exe` |
| No COM automation server is registered; no IDispatch automation surface. | `HKLM/HKCU\Classes` scan, ProgID/TypeLib scan, string corpus |
| The IDE is a CoDeSys 2.3 derivative: modules `sc_*` (project/object), `us_*` (codegen/upload), `on_*` (online), `ed_*` (editors), plus `mew_lib.dll` (MEWNET), `fp2asc.dll`, `TbCon.mak`‑style target tables. | `Mak\` inventory, exports |
| `on_serv.dll` exports the online engine: `Download/Upload/Load/Store/Login/Logout/Set/Force/UnForce/Reset/OnlineChange/TestRun*` on `COnlineServerBase`/`COnMastOnlineServer`/`CMewnetOnlineServer`. | `inspect_native_exports` on `on_serv.dll` (108 exports) |
| Command‑line layer lives in `sc_app.dll`: `CCommandLine` (`ParseParam`, `Process`, `GetBatchFile`, `IsBatchMode`, `IsCommandLineFile`, `ShallBeInvisibleAndTerminateAfterSnapshotCreation`), `CBatchMode` (`ParseBatchCmdLine`, `ParseSCBatchFile`, `ExecuteBatchStatementList`), `CVersionControl`. | string corpus + exported C++ symbols |
| Switch literals in the image: `checkonly`, `nologo`, `autorecover`, `create_snapshot_from_plc_project`, `create_snapshot_from_file_project`. Dialogs: `Syntax error in batch command line:`, `Do you really want to execute batch file '%s' ?`, `No syntax errors in batch file '%s'.`, `You are using the basic version in batch mode!!!` | string corpus |
| Project formats: `.pro` = frame stream container (`u32@0 = size-1`, `0x800`-aligned, `u32@8` = usedLength) with a fixed 18-frame `FE FE` catalogue and ten 401-byte `SCOBJ_TAB`/`SCCONT_TAB`/`SCDECL_TAB`/`SCCOM_TAB`/`SCCRL_TAB` `.dat`/`.idx` records (`.idx` pages are always empty), writer paths embedded (`C:\_FPWinPro_Trunk_1\bin\Makdeb\*.pro!<TABLE>`); `.asc` = CoDeSys ASCII export, two dialects: project export (`BEGIN_OBJECT … END_OBJECT`, settings only) and IEC text (library/POUs, UTF‑16LE). | container scans, `Library\*.ASC`, `Samples\*.asc` |
| Verified CLI behaviour of this build: `<exe> <project>` opens the GUI; `<exe> create_snapshot_from_file_project <project>` converts/writes `<project>.pro/.log/.ini`; `<exe> /batch "<text>"` feeds the inline batch parser (dialogs are the reporting channel). | black‑box runs, dialog capture |

### The crash that was *not* a bug

Early runs crashed with an unhandled `0xC06D007E` (delay‑load failure). Parsing the 60 MB
minidump (`DelayLoadInfo` → `pidd` → delay‑import descriptor) identified **`PxMewUserIF.dll`**,
delay‑loaded by `mew_lib.dll`. In a 32‑bit host that DLL returned Win32 **1114**
(`DLL_INIT_FAILED`) — its `DllMain` could not initialise. Root cause in this session was the
DSH file sandbox: the IDE and the MEWNET DLL need to write their own configuration next to the
installation, and denial turned into the delay‑load abort. With normal write access the same
binary opens projects correctly (and the first prompt is just the v6→v7 conversion dialog).
`fpwin_doctor` reproduces this exact diagnosis at runtime.

## Tools

| Tool | Needs IDE? | What it does |
|---|---|---|
| `fpwin_info` | no | Installation root, EXE/PE facts, helper DLLs, registry lines, verified CLI forms, formats |
| `fpwin_doctor` | no | Layout checks, 32‑bit EXE check, MEWNET `PxMewUserIF.dll` 32‑bit load probe (the 1114/0xC06D007E trap) |
| `fpwin_asc_parse` | no | Parse `.asc` (both dialects): project metadata, PLC types, POUs, DUTs, tasks, IEC variable declarations |
| `fpwin_pro_inspect` | no | `.pro` container scan: block table offsets, header, embedded metadata, printable strings |
| `fpwin_pro_parse` | no | **Parse the `.pro` SC container** into an object model: object tree (project / PLC config / tasks / POUs / DUTs / globals), object ids + parents, confirmed type codes (PROGRAM `0x0F`, FUNCTION_BLOCK `0x10`, FUNCTION `0x11`, DUT `0x0C`, global list `0x0D`), the POU list, each POU's reconstructed **source text** (`includeSource`), decoded **variable declarations** (`includeDeclarations`), **DUT field lists** (`includeDuts`), **global variables** (`includeGlobalVariables`: scope / name / type / address / initial value / comment), **tasks** (`includeTasks`: SINGLE / INTERVAL / PRIORITY plus the **PROGRAMs assigned to each task**, i.e. `PROGRAM X WITH <task>`) and decoded **SFC charts** (`includeSfc`: elements in chart order — step / initial-step / final-step / transition / divergence / branch-start / branch-end / convergence — with raw link ids, resolved **wiring (in/out)**, **transition FROM/TO steps**, step action lists and transition body language/body length). Validated on all 27 shipped `.pro`/`.asc` pairs, plus a 42-container coverage audit
(`work/coverage-audit.js`: 0 parse errors, 0 warnings, 36/42 containers at full decode
coverage) — see [PRO-FORMAT.md](PRO-FORMAT.md) §7 and §10. Returns `sha256` (for `fpwin_pro_write`) and `pagination` metadata for every list |
| `fpwin_pro_write` | no | Append-only `.pro` writer (see “写入安全流程”): requires `expected_sha256` + `diff_sha256` from a `dryRun:true` preview; writes a new out file, reads it back from disk, writes `<out>.review.json` |
| `fpwin_verify_saved` | no | Re-check a written copy against its `review.json`: output sha256, re-parse counts/warnings, manifest path/version; also reports whether the source still matches the recorded hash |
| `fpwin_open_project` | yes | Open a project in the GUI, auto‑answer the v6→v7 conversion prompt, report windows/dialogs/file deltas |
| `fpwin_snapshot` | yes | Headless‑ish convert/snapshot on a **copy** (`create_snapshot_from_file_project`), returns produced `.pro/.log/.ini` |
| `fpwin_batch` | yes | Run `<exe> [project] /batch "<commands>"`, capture the dialogs that the batch parser uses to report syntax errors and confirmations |
| `fpwin_windows` | yes | List windows/dialogs of a running FPWIN process or click a named dialog button (e.g. `确定`, `是(&Y)`) |
| `fpwin_plc_probe` | no (LAN) | Discover PLC reachability: local COM ports, Panasonic `PIDSX PLC USB-COM` adapters, and whether the PLC answers MEWTOCOL‑COM `RT` over TCP/UDP (`host`) or over a COM port (`com`, serial bridge). Start joint debugging here |
| `fpwin_plc_status` | no (LAN) | Read PLC status over MEWTOCOL‑COM (`RT`): CPU type/version, RUN/STOP, error flag, self‑diagnostic code. `host` for Ethernet, `transport:"serial"+com:"COM6"` for a COM port |
| `fpwin_plc_read` | no (LAN) | Read DT/SD words and R/X/Y bits (`points:[{area,address,count}]`); counts > 27 words are split automatically |
| `fpwin_plc_write` | no (LAN) | Write DT/SD words and R/X/Y bits; response BCC is validated and PLC error codes (`66` range, `40` BCC…) are surfaced |
| `fpwin_plc_monitor` | no (LAN) | Poll points N× and return timestamped samples (lightweight trend/commissioning snapshot) |
| `fpwin_variables_export` / `fpwin_variables_import` / `fpwin_variables_apply` | yes (IDE) | Project variable CSV round‑trip through the IDE menus (项目 > 导出/导入 > 变量作为CSV文件); `_apply` exports, patches (set/add/remove) and imports in one call. Experimental: the IDE side needs an interactive desktop |

### Honest limitations

- The accepted **batch command grammar is not documented** in the shipped help and this OEM
  build rejects the classic CoDeSys 2.3 command file text; `fpwin_batch` therefore returns the
  dialog text as the oracle instead of guessing. `create_snapshot_from_file_project` is the one
  batch‑adjacent path that is fully verified.
- `.pro` **object layer, POU source, declarations, DUTs, globals, task bindings and SFC charts are decoded**
  (`fpwin_pro_parse`, details in [PRO-FORMAT.md](PRO-FORMAT.md)): project tree, object ids/parents,
  POU type codes, zlib/UTF-16 body text (79/79 bodies match the 27 `.asc` exports), declaration
  records (300/300 explicit variables = 100%; `EN`/`ENO` are implicit and not stored), DUT field
  lists (12/12 DUTs, 84/84 fields), global variables (99/99, including FP addresses such as
  `%IX0.0` and the empty-AT-slot record variant), task settings (653/653 tasks,
  1959/1959 SINGLE/INTERVAL/PRIORITY values), program-to-task assignments (32/32
  `PROGRAM X WITH <task>` bindings: one kind 4 name frame per assignment under the task object;
  the setting frame's numeric ids are those binding records' own ids, listed in assignment order;
  7.7 writes the same records as `FC FC` frames with UTF-16 names, and zeroed ones surface as
  `emptyIds`)
  and SFC charts (4/4 charts, 28/28 steps, 41/41 actions,
  29/29 transitions, 22/22 transition bodies, 58/58 FROM/TO links: binary element records with
  action lists, transition body language/bodies and a per-chart link table that encodes the SFC
  flow — the four branch pseudo-elements 11–14 are decoded as divergence / branch-start /
  branch-end / convergence, so parallel divergences and merges reconstruct exactly). Still
  undecoded: custom type names behind
  `typeRef != -1` (none occur in the 27 shipped samples; every record stores the type name
  inline). `fpwin_pro_inspect` remains the low-level heuristic scan (table offsets + strings).
- **Content coverage across project versions.** The structure decodes on every container tested
  (42/42: container header, frame chain, object tree, `0` parse errors, `0` warnings) and both
  content dialects are now decoded (see [PRO-FORMAT.md](PRO-FORMAT.md) §5.1/§5.7, §9, §10):
  - **POU bodies**: the 6.00 dialect wraps LD/FBD/IL text in `BODY…END_BODY`; the 7.5/7.7 dialect
    stores the body section (`0x1A`) as `u32 char count + UTF-16LE text + 0–8 metadata bytes`
    (ST language). `pouSource()` decodes both and reports `dialect: 'body-text' | 'counted'`.
    Across the audited set **161 of 176** POUs yield text (6.00: 101/106, 7.5/7.7: 60/70); the
    only bodies without text are the 15 SFC charts, whose body is a binary graph by design.
  - **SFC charts**: 6.00 uses u16 element fields, 7.5/7.7 uses a u32 layout and adds element
    **kind 9 = jump**; both are decoded. The 15 audited charts yield **3442 elements** and
    **1217/1217 transitions with FROM/TO links** (6.00: 5 charts/106 elements/34 transitions;
    7.5/7.7: 10 charts/3336 elements, jumps resolved through to their target step).
  - **Revisions**: `FC FC` frames are the per-save history of a record, `FA FA` is the current
    revision; the reader keeps only the current revision (`currentChunks()`), so old versions do
    not double the body text or the declaration list.

  `proparse-cli.js <file.pro> --coverage` prints the per-project numbers (also `--json` →
  top-level `coverage`); full audit output is in `work/coverage-audit.txt`.
- **Still open**: 7.5/7.7 transition *bodies* (their `转移条件` folder lists 9 body ids that do not
  resolve to objects, and most 7.5 transition records carry `hasBody=0`), the `.idx` page format,
  the SFC link-table token and a few field meanings (PRO-FORMAT.md §9).
- `.asc` project exports carry **settings only** — POUs live in the `.pro` container. Use the
  `Library\*.ASC` files or an object export to get IEC source.
- GUI tools drive the real IDE window; they need an interactive desktop session.

## 写入安全流程（2026-12-23 新增）

### 只读模式与工具注解

- 启动参数 `--read-only`，或环境变量 `FPWIN_READ_ONLY=1`。
- 只读模式 `tools/list` 只暴露 10 个只读工具（`fpwin_info`、`fpwin_doctor`、`fpwin_asc_parse`、`fpwin_pro_inspect`、`fpwin_pro_parse`、`fpwin_verify_saved`、`fpwin_plc_probe/status/read/monitor`）；`fpwin_pro_write`、`fpwin_open_project`、`fpwin_snapshot`、`fpwin_batch`、`fpwin_windows`、`fpwin_plc_write`、`fpwin_variables_export/import/apply` 会被隐藏，直接调用返回 `isError`。
- `tools/list` 的每个工具带 MCP `annotations`：`readOnlyHint`、`destructiveHint`、`openWorldHint`（PLC 工具为 true；`fpwin_plc_write` 等破坏性工具 `destructiveHint:true`）。写模式下共 19 个工具。

### 路径围栏（可选）

- `node server.js --root "D:\PLC" --root "D:\发布包" --output "D:\复核副本"`；也可用 `FPWIN_ROOTS`（`;` 分隔）与 `FPWIN_OUTPUT`。
- 配置后，输入文件必须在 root/output 内（相对输入路径以第一个 `--root` 为基准）；`fpwin_pro_write.out`、`fpwin_snapshot.outputDir`、`fpwin_variables_export.out` 必须在 output 内（相对输出以 `--output` 为基准）。
- 始终拒绝 UNC/网络路径、NTFS 备用数据流（`a.pro:stream`）和 Windows 设备名（CON/PRN/COM1…）。
- 不配置时保持原行为（不限制路径）。建议把 `--read-only` 或 `--root/--output` 写进 MCP 配置。

### `.pro` 写入三步

1. `fpwin_pro_parse {file}` → 记下 `sha256`（同时返回 `layout.write_preflight`）。
2. `fpwin_pro_write {file, ops, dryRun:true, expected_sha256}` → 返回结构化 `diff` 和 `diff_sha256`，不落盘；`expected_sha256` 不匹配会被拒绝。
3. `fpwin_pro_write {file, ops, out, dryRun:false, expected_sha256, diff_sha256}` → 校验令牌后写入：临时文件 → 磁盘回读比对 → 重新解析 → 原子改名；在 `out` 旁生成 `<out>.review.json`（源/产物哈希、计数、steps、`requires_full_compile:true`、`compiled_by_mcp:false`）。
4. `fpwin_verify_saved {file: out}` → 复核产物哈希、重解析计数/告警与清单一致；`source.same_as_recorded` 表示原始工程是否又变过（仅信息，不影响 `ok`）。

- 令牌绑定 **源哈希 + ops + 候选产物哈希**；任何一项变化都必须重新 preview。
- 默认不覆盖已有 `out`（只有 `overwrite:true` 才允许）；拒绝原地写入（`out === file`）。
- 写入前结构预检：`size % 0x800 == 0`、`usedLength` 在容器内、parser warnings 为 0；否则拒写。`fpwin_pro_parse.layout.write_preflight` 可先看原因。
- 写后仍需在 FPWIN Pro 里「编译全部」；本 MCP 不编译 `.pro`。`review.json` 只能证明文件与清单一致，不能证明可编译或运行正确。

### 返回格式

- `tools/call` 对对象结果同时返回 JSON 文本与 MCP `structuredContent`（旧客户端仍读文本）。
- `fpwin_pro_parse` 新增 `sha256`、`layout`、`pagination`；`offset`/`maxObjects` 对所有列表生效，`pagination.lists.<name>` 给出 `total / returned / next_offset`。
- `fpwin_variables_import` / `fpwin_variables_apply` 新增可选 `expected_sha256`，返回 `before/after.sha256`。

## Install into DeepSeek Harness

Register the server in your MCP configuration (`mcp.json` / `mcpServers` block):

```json
{
  "mcpServers": {
    "fpwin-pro": {
      "command": "C:\\path\\to\\node.exe",
      "args": ["C:\\work\\fpwin-mcp\\server.js"],
      "env": { "FPWIN_ROOT": "D:\\FP7752" }
    }
  }
}
```

`FPWIN_ROOT` is optional — the server probes `D:\FP7752`, the standard Program Files
locations, and the installer's registry key. A ready-made template lives in
[mcp.example.json](mcp.example.json).

For a read-only session add `"--read-only"` to `args` (or set `"FPWIN_READ_ONLY": "1"` in
`env`). To confine file access add `"--root", "D:\\PLC"` (repeatable) and
`"--output", "D:\\复核副本"`; the write tools then only accept output paths under that directory.
See “写入安全流程” above for the sha256 → dryRun → diff_sha256 write flow.

Panasonic's own sample projects are **not redistributed** here (they ship with the IDE and are
Panasonic copyright). Copy your local `Samples\English\*` / `Library\*.ASC` into `fixtures/`
before running the sample-based checks — see [fixtures/README.md](fixtures/README.md).

## Run / test

```powershell
# protocol + offline tools (fast, no IDE)
node test\smoke.js --offline
# IDE-backed tools (opens the IDE, ~1-2 min)
node test\smoke.js --ide --batch
# one-shot parser check
node server.js --self-test fixtures\MLIB.asc --vars

# PLC online (MEWTOCOL-COM): byte-accurate mock + the MCP tool handlers
node test\mewtocol.test.js        # 21 protocol/frame tests (mock TCP/UDP)
node test\plc-tools.test.js       # 8 end-to-end tool tests (status/read/write/monitor/probe)
node test\serial-transport.test.js # 9 serial-transport tests (fake bridge, no hardware)
node test\variablecsv.test.js      # 7 variable-CSV patch tests (real IDE export fixture)
node test\safety.test.js           # 6 groups: read-only/annotations, sha256 write contract, review.json, pagination, path fences
node tools\plc.js mock            # start the mock PLC on 15007 (DT/R/X/Y/SD)
node tools\plc.js probe --host 192.168.0.10
node tools\plc.js status --host 192.168.0.10
node tools\plc.js read  --host 192.168.0.10 --dt 0:8 --r 0:4 --x 0:8
node tools\plc.js write --host 192.168.0.10 --dt 0=100,200 --r 0=1,0
node tools\plc.js monitor --host 192.168.0.10 --dt 0:2 --samples 5 --interval 1000

# PLC over a COM port (FP-XH USB cable "PIDSX PLC USB-COM (COMn)", or RS232C COM0
# through a USB-RS232 adapter) - tools/serial-bridge.ps1 holds the serial port
node tools\plc.js probe  --serial COM6
node tools\plc.js status --serial COM6 --baud 115200 --parity none --station 1
node tools\plc.js read   --serial COM6 --dt 0:8 --x 0:8
node tools\plc.js write  --serial COM6 --dt 0=100,200

# .pro parser: fixture assertions + the 27 sample pairs + type-code census + source text + declarations
node test\proparse.test.js
node test\parse-pro.js "D:\FP7752\Samples\English"
node test\parse-source.js "D:\FP7752\Samples\English"   # POU bodies vs .asc BODY…END_BODY
node test\parse-decl.js "D:\FP7752\Samples\English"     # variable declarations vs .asc VAR blocks
node test\parse-dut.js  "D:\FP7752\Samples\English"     # DUT fields vs .asc TYPE blocks
node test\parse-glob.js "D:\FP7752\Samples\English"     # global variables vs .asc CONFIGURATION VAR_GLOBAL
node test\parse-task.js "D:\FP7752\Samples\English"     # task settings vs .asc TASK blocks
node test\parse-bind.js "D:\FP7752\Samples\English"     # PROGRAM X WITH <task> bindings vs .asc
node test\parse-sfc.js  "D:\FP7752\Samples\English"     # SFC charts vs .asc SFC * blocks
node tools\typecensus.js "D:\FP7752\Samples\English"
node work\coverage-audit.js                              # 42-container decode-coverage audit → work\coverage-audit.txt

# standalone CLI (no MCP server involved)
node proparse-cli.js "fixtures\samples\Flasher (Timer, LD).pro" --pous
node proparse-cli.js "fixtures\samples\Flasher (Timer, LD).pro" --bodies
node proparse-cli.js "fixtures\samples\Flasher (Timer, LD).pro" --body FlasherSolution1
node proparse-cli.js "fixtures\samples\Flasher (Timer, LD).pro" --decls
node proparse-cli.js "fixtures\samples\Flasher (Timer, LD).pro" --decl FlasherSolution1
node proparse-cli.js "fixtures\samples\Set and read the real time clock.pro" --duts
node proparse-cli.js "fixtures\samples\Set and read the real time clock.pro" --dut BCD_DATE_TIME
node proparse-cli.js "fixtures\samples\Coffee machine (SFC).pro" --globals
node proparse-cli.js "fixtures\samples\Coffee machine (SFC).pro" --tasks
node proparse-cli.js "fixtures\samples\Coffee machine (SFC).pro" --sfc
node proparse-cli.js "fixtures\samples\Coffee machine (SFC).pro" --json   # counts.sfcCharts + sfc elements + coverage
node proparse-cli.js "fixtures\samples\Coffee machine (SFC).pro" --coverage # decoded/total counts for this project
node proparse-cli.js "工程.pro" --out-dir out\bodies      # write every POU body to a file
node proparse-cli.js "fixtures\samples\Coffee machine (SFC).pro" --asc "fixtures\samples\Coffee machine (SFC).asc"

# call one MCP tool directly (also works where piped stdio is blocked)
node server.js --call fpwin_pro_parse '{"file":"fixtures\\samples\\Flasher (Timer, LD).pro"}'
```

## Next steps that would add real value

The 7.5/7.7 content dialect (POU bodies, SFC element stream, `FC FC` revisions) is decoded as of
2026-12-07, which took every audited container to "all text bodies + all SFC elements + all
wiring". What is still missing:

1. **7.5/7.7 SFC transition bodies.** `转移条件` (Transitions folder) holds a list of 9 body ids
   (186/188/191/197/199/222/233/234 …) that do not resolve to objects, while 113 of the 128
   transition records of one chart carry `hasBody=0`. 6.00 stores a per-transition object body;
   7.5/7.7 apparently moved it somewhere not yet located. Until then `element.body` stays `null`
   for those transitions (the transition names and FROM/TO are decoded).
2. Finish the remaining `.pro` byte-level details (see [PRO-FORMAT.md](PRO-FORMAT.md) §9):
   the SFC trailer field width (u32 vs u16+u16), the 3 un-diagnosed same-set/different-order
   `programIds` tasks, the table-descriptor fields `+0x18`/`+0x1C`, and the `token` word in
   SFC link-table rows.
   Already resolved: the container length field is `u32@0 == size-1`
   (43 containers, 64 KiB … 3.1 MiB), the `FE FE` catalogue is a fixed 18-frame table directory,
   the `.dat`/`.idx` table records are decoded (`tables()`), 7.7.x declaration records carry a
   per-record GUID, and `typeRef` is always the inline-type sentinel (no UDT id sample).
   `programIds` are binding-record ids, the 22-byte SFC stream terminator is the chart trailer
   whose last u32 is the Steps folder id (5/5 6.00 chart sections; 7.5/7.7 charts carry no
   trailer), and **7.7 program names resolve**: 7.7 writes the binding records as `FC FC`
   frames, names are plain UTF-16 so CJK PROGRAM names work (`示例程序_CON`), and zeroed
   binding records are reported as `emptyIds` — the 7.7 sample resolves 9/11 names.
3. Decode the compiled symbol `.log` written by the snapshot path (contains
   `The_Symbol_Table`, `ROM_Config`, `ROM_Upload`, `ROM_Pool`) → variable table with addresses.
4. Wrap `on_serv.dll`'s online server (Login/Set/Refresh/Force) or MEWTOCOL‑COM directly for
   PLC I/O; that is the only path to live values, since no scripting/COM API exists.

---

## PLC 在线联调（MEWTOCOL‑COM）

在线访问不经过 IDE：`lib/mewtocol.js` 是零依赖的 MEWTOCOL‑COM 客户端，`server.js` 暴露四个工具
（`fpwin_plc_probe/status/read/write/monitor`），`tools/plc.js` 是同一套逻辑的 CLI。

### 已实现并实测的部分

| 项 | 证据 |
|---|---|
| 帧格式：`%EE#命令数据BCC CR` / `%EE$…BCC CR` / `%EE!错误码BCC CR` | `test/mewtocol.test.js` 21/21 通过（含 FPΣ 手册示例帧逐字节比对） |
| 命令：`RD/WD`（DT、SD=DT90000+n）、`RCS/WCS`（R/X/Y 位）、`RT`（状态） | 同上；>27 字自动拆帧，写 >24 字拆帧 |
| BCC 校验、错误码（40/41/42/66…）、超时/断连 | 同上（mock 主动返回坏 BCC、越界地址都覆盖） |
| MCP 工具端到端（status/read/write/monitor/probe） | `test/plc-tools.test.js` 8/8 通过（真起 mock、真走工具 handler；写后回读 42/65535、40 字跨帧、越界 66、超时） |
| 串口传输 `transport:'serial'`（FP‑XH USB 口 / RS232C COM0） | `test/serial-transport.test.js` 9/9 通过（真 spawn 子进程、真走行协议；开不了口报 `TRANSPORT_ERROR`、口静默报 `TIMEOUT`、关客户端不留子进程） |
| 真串口桥（PowerShell + 真 COM 口） | `node tools/plc.js status --serial COM6`：COM6 能打开、能写、1.2 s 后报 `TIMEOUT: no response from COM6 within 1200 ms (no bytes received)` |
| CLI 冒烟 | `node tools/plc.js read --host 127.0.0.1 --port 15007 --dt 0:2` 返回 mock 值 |

### 接真机的现状（2026‑12‑07，已插上 PLC）

用户把 FP‑XH 的 USB 方口（type‑B）线插到了本机：设备管理器里是
`PIDSX PLC USB-COM (COM6)`（`USB\VID_0986&PID_0320`，驱动 `PIDSX_PLC_USB 1.0.0.0`，
`\Device\Spccom1`）。**但这条 USB 口对 MEWTOCOL 完全不应答**：

| 试过的东西 | 结果 |
|---|---|
| `%01#RT**`（`**` = 让 PLC 跳过 BCC 校验）、真 BCC 的 `RT` / `RDD0000000001` | 0 字节 |
| 站点 01–99 全扫（115200 8N1 / 8O1 / 8E1，9600 8N1 / 8O1） | 0 字节 |
| 波特率 9600/19200/38400/57600/115200 × 8N1/8O1/8E1/7E1 × DTR/RTS 四种组合 | 0 字节 |
| 连发 8 帧（72 字节，试驱动攒包）、慢发、`\\.\COM6` 写法 | 0 字节 |
| `[IO.Ports.SerialPort]` 写入 | 每次 `Write()` 成功、`BytesToWrite` 归零，PLC 从不回 |

结论：口能开、能写、PLC 一声不吭——**不是帧格式问题，是 FP‑XH 的 USB 口根本不做 MEWTOCOL**。
FP‑XH 通信篇 1.1.2「通信端口对应功能一览表」只有 **COM0～COM4 五列，没有 USB 列**；
USB（Mini‑B）在 1.1.1 / 第 2 章里只作为“与工具软件（FPWIN）连接”的编程口。
（老 **FP‑X** 才有“USB 与 COM2 二选一”的说法，FP‑X 的 USB 列能标 MEWTOCOL 从站；
把那条套到 FP‑XH 上是错的。)所以 USB 线上等不到任何回包是**预期行为**，不是参数没对上。

要真机在线，只能走 FP‑XH 的 COM 口或以太网：

1. **RS232C COM0（标配，3 线 RS232C）** + 一个 USB‑RS232 转换器：
   PLC 侧 COM0 的 SD/RD/SG 接转换器，FPWIN 里把系统寄存器 COM0 模式设为
   computer link（MEWTOCOL）、站号 1、波特率/格式与命令一致；
   然后 `node tools/plc.js status --serial COMx --baud 115200 --parity odd`。
   串口传输这边已经做好并测过（见上表）。
2. **以太网**：带以太网的 FP‑XH 机型直接 `node tools/plc.js probe --host <IP>`，
   MEWTOCOL TCP 5007 一般开箱可用，不用改 PLC 参数。
3. **FPWIN「在线」**：走工具协议（不是 MEWTOCOL），只能靠 GUI 自动化做监视/改写，
   是临时手段，不是 `fpwin_plc_*` 的路线。

串口跑通后：`status` → `read --dt 0:8 --x 0:8` → `write --dt 0=100` 再 `read` 回读 →
`monitor --dt 0:2 --samples 5`，把 CPU 型号/版本和实际点位值回填到本节。

> **2026‑12‑10 补测（C‑NET 证据）**：FPWIN 用 C-NET(RS232C,USB) + COM6 + 9600 / 8bit / 1bit / 奇校验 能连上这台 PLC，\n> 状态栏出现 PLC: OK / Remote RUN；而同一参数下发 MEWTOCOL RT 帧仍然 0 字节 → COM6 是 C‑NET 编程通道，不是 MEWTOCOL。\n> 完整记录（含下次怎么接的三条路线）见 [PLC-ONLINE.md](PLC-ONLINE.md)。\n\n### 已知限制（写清楚，避免误用）

- **串口只在本机能验证到“开/写/超时”这一层**：`lib/mewtocol.js` 的 serial 传输靠
  `tools/serial-bridge.ps1`（PowerShell 子进程 + 行协议 JSON）实现，因为 Node 没有串口 API、
  本仓库又坚持零依赖。桥本身跑通了（真 COM6 开到写），但**还没有任何一台 PLC 用它回过帧**。
- **`PIDSX PLC USB-COM` 不是透明串口（实测推断）**：至少在这台 FP‑XH + 这套驱动上，
  第三方按 ASCII 帧写进去得不到任何回包；不确定是驱动层还是系统寄存器层的问题。
- **SD 基址**：MEWTOCOL 没有独立 SD 命令，`readSD(n)` 实际读 DT90000+n（`sdBase` 可改）；
  FP7 走 MEWTOCOL7，不在本模块范围。
- **RT 字段**：CPU 型号/容量的解码表随系列不同，已解出的字段先按手册核对再用。
- **写操作**：`fpwin_plc_write` 会直接改 PLC 内存，且没有“确认”参数；联调前先读后写，
  生产机请先用 `monitor` 确认地址。

## 变量 CSV 导入导出的坑（2026‑12‑08 实测补充）

`fpwin_variables_apply` = IDE 导出 CSV → 文本级改 CSV → IDE 导入 CSV → 保存。CSV 是
UTF‑16LE+BOM、分号分隔、`VAR_GLOBAL;名字;IEC地址;FP地址;类型;初值;注释`，格式本身没问题
（`test/variablecsv.test.js` 7/7，用的是 IDE 真导出的 `work/ide/front-globals.csv`）。踩到的坑：

| 现象 | 原因 | 处理 |
|---|---|---|
| 新增的全局变量导不进去 | 旧实现把记录插在 `SECTION;TYPE` 前，那是 POU_POOL/TYPE 区，不在 `SECTION;GLOBAL_VARS` 里，IDE 直接丢 | `insertPosition()` 改为插到 `SECTION;GLOBAL_VARS` 段内最后一个 `VAR_GLOBAL` 之后（`test/variablecsv.test.js` 覆盖） |
| 空地址的变量导出里看不到 | 项目 ini 的 `[FileExport\Csv] OnlyValidAddresses = true` | 新增变量必须带合法 IEC/FP 地址才会被再次导出；否则只在内存里，重导出就"消失" |
| 导出里混着 `VAR_EXTERNAL;<库名>.*` | 导出器把库的对外变量也列出来 | 正常现象，别删；新增记录要插在同 scope 的块里 |
| 导出/导入偶尔"对话框没出来" | **桌面被锁**（显示"请使用你的 PIN 登录"）时 FPWIN 窗口收不到按键，自动化全部超时 | 先确认桌面已解锁、FPWIN 窗口在前台，再跑 `fpwin_variables_*`；这一层没法在锁屏下工作 |



`.pro` 是**可写**的：只追加、不移动任何已有字节。完整说明见 `PRO-WRITE.md`，
实现见 `lib/prowrite.js`，入口两个：

| 入口 | 用法 |
|---|---|
| MCP 工具 `fpwin_pro_write` | `{ file, ops, out?, dryRun?, expected_sha256?, diff_sha256?, overwrite? }`：先 `dryRun:true` 取 `diff_sha256`，再带 `expected_sha256 + diff_sha256` 确认写入；拒绝原地写入，写后生成 `<out>.review.json`，用 `fpwin_verify_saved` 复核（详见“写入安全流程”） |
| CLI `node tools/pro-write.js` | `<in.pro> <out.pro> --globals-scan` / `--copy 模板.pro:POU名 --decls decls.json` / `--ops ops.json` / `--dry` |

支持的 op：

| op | 作用 | 验证 |
|---|---|---|
| `add_global_vars` | 追加全局变量（`preset:"scan"` = 扫码流程那 7 个） | globals 31→38，7/7 字段正确 |
| `add_program` | 新建 PROGRAM（对象帧 + 头/主体 段 + 局部声明 + 正文） | objects 52→55，正文逐字节一致 |
| `copy_program_from` | 从另一个 `.pro` 抄 POU 正文（声明可覆盖） | 同上 |
| `add_task_binding` | 把 PROGRAM 绑到任务（追加 kind 4 绑定帧 + 原地改写设置帧的 count/ids） | `binding ids: 144=主程序A  321=扫码流程` |
| `set_pou_text` | 原地替换 POU 正文（要求放得进帧内余量） | 2136→2158 字符，余量 3 字节，回读一致 |

全部经 `create_snapshot_from_file_project` 打开并重写验证：**0 对话框**，
重写后 55 对象 / 2 POU / 38 全局变量 / 35 声明 / warnings 0。

### 解剖与排查工具

| 工具 | 用途 |
|---|---|
| `tools/pro-anatomy.js` | `hex` 十六进制转储 / `tables` 五张表目录 / `slots` 表槽比对 / `region` 追加点推算 / `hdrstats` 帧头字段统计 / `zextract` 解出全部 zlib 正文 / `poushape` POU 段与内容帧形状 |
| `tools/pro-write.js` | 写入 CLI（薄封装） |

规范：`PRO-FORMAT.md` §16（写入配方 / 两个坑 / 帧头定稿值）、§17（未覆盖）。
素材来源、伴生 `.ini`/`.xml` 结论、回归与 IDE 验证链：`PRO-WRITE.md`。

### 变量 CSV 实测结果（2026-12-09，真 IDE + 真工程）

测试工程：`work/ide2/line.pro`（某产线工程的本地副本，不随仓库分发）。

| 动作 | 结果 | 证据 |
|---|---|---|
| 导出（项目 > 导出 > 变量作为CSV文件 > 全局变量） | **通过** | 菜单走通 → 「CSV导出全局变量列表」→ 导出(&E) → 保存到 `%TEMP%\line.csv`（2054 B，UTF-16LE）→ 自动改名到请求的路径 |
| 导入（set 改注释） | **通过** | `fpwin_variables_apply` 返回 `diff.changed: <变量名>.comment = MCP_E2E_BOOL`；独立解析 `.pro` 也看到该注释 |
| 导入（add 新变量） | **不生效**（工具会给出 `warnings`，`verified:false`） | CSV 里加了 `G_McpBool`，导入后工程全局变量仍是 38 个：FPWIN 的导入器只把 CSV 行映射到**已存在**的变量，新变量要在映射对话框里手动「选定>>」 |
| 导入（remove 删变量） | **不支持** | CSV 导入器从不删除变量（工具同样报 warning） |

UI 流程（7.5.2.0，踩坑后确定下来的顺序）：

1. 菜单必须**一次 SendInput 发完**（ALT+P → ↓×7 → → → ↓×2 → → → Enter）。分两次调用时，第二次会先 `Activate` 主窗口，把已经弹出的菜单关掉，于是箭头全部落空——这就是「导出菜单没反应」的真正原因。
2. 导出：`CSV导出全局变量列表`（默认按钮是「保存导出配置」，不是导出）→ 点 `导出(&E)` → `导出到文件` 保存框（默认名 = 工程名.csv，文件夹来自 `.ini` 的 `Directory`；IDE 有时会退回 %TEMP%）→ 若提示已存在点 `是(&Y)`，再点 `保存(&S)`。
3. 导入：选文件后先弹 `保存CSV导入配置`（.csi）→ `取消` → `CSV导入全局变量列表` → `导入(&I)` → 每个已存在变量弹一次「替换存在的变量吗?」→ `全是`。
4. 关闭：必须让 IDE 自己关（项目 > 关闭 → 否/是）。强杀会留下 `项目管理器恢复` 对话框，下次启动直接卡住；`openProject()` 现在会先优雅关闭，必要时强制结束再重开，并在菜单导航前清掉残留对话框。


### add 为什么还没做通（2026-12-10 复核）

新增变量两条路都试过，都不成立：

| 尝试 | 结果 |
|---|---|
| CSV 导入器自动导入新行 | 不行。导入映射对话框 `CSV导入全局变量列表` 只把**已存在**变量做映射；新变量要先在对话框里「选定(A) >>」把它移到项目侧。该对话框是自绘控件：两个 `ListBox`、行号 `Edit`+`msctls_updown32`、`选定(A) >>`/`导入(I)` 都是 Button 类窗口（BM_CLICK 不需要前台，可用），但**行号输入和鼠标点击需要窗口在前台**，而自动化运行时浏览器常常抢焦点，这一步没能稳定跑通。 |
| 用 `lib/prowrite` 追加全局变量记录 | 不行。追加后用自己的解析器能看到 38→39 个变量，但让 FPWIN 重新导出变量 CSV 时**新变量不在列表里**（仍 21 行）——说明追加的记录没有被 FPWIN 认可（字段布局/索引未挂接），不能当成功。 |

结论：`fpwin_variables_apply` 的 `add` 会如实返回 `verified:false` + warning，不会假装成功；`remove` 同样只报 warning（CSV 导入器从不删变量）。**已验证可用的只有 `set`**（改注释/初值），这条是真的写回 `.pro` 并复核过的。
