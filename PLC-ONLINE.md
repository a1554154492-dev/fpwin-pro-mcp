# PLC 在线联调留档（2026-12-10）

给以后接手的人（或未来的自己）：**FP-XH 的 COM6 这条线能连 PLC，但只跑松下的 C-NET 工具协议，
不跑 MEWTOCOL**。所以 `fpwin_plc_*` 那套工具在 COM6 上永远读不到东西；要读真值只有三条路，
见文末「下次怎么接」。

## 1. 现场事实

| 项 | 值 |
|---|---|
| USB 设备 | `PIDSX PLC USB-COM (COM6)`，`USB\VID_0986&PID_0320\0-98765432`，驱动 `PIDSX_PLC_USB 1.0.0.0`（`\Device\Spccom1`） |
| FPWIN | Control FPWIN Pro 7.5.2.0（`D:\FP7752\Mak\fpwinpro.exe`） |
| 工程里保存的通信设定 | `C-NET(RS232C): COM8, 9600, 8 O`（COM8 本机不存在 → 直接用工程设置连会报「在线连接无法与目前的通信和网络参数设置建立」） |
| 实际能连上的会话设置 | 在线 → 通信设置：网络类型 `C-NET(RS232C,USB)`、端口 `COM6`、`9600` bps、8 bit、1 bit、**奇校验**、超时 5 s |
| 连上后的状态栏 | `PLC: OK`　`Remote RUN`　`C-NET(RS232C): COM6, 9600, 8 O` |

## 2. 为什么 MEWTOCOL 不行（实测，不是猜）

| 尝试 | 结果 |
|---|---|
| `9600 8O1`、站号 1：`%01#RT…` | 0 字节，超时 1.5 s |
| `9600 8O1`、站号 0：同上 | 0 字节 |
| 115200 / 9600 × 8N1 / 8O1 / 8E1，站号 01–99 全扫（2026-12-07，PLC 同样插在 USB 口） | 全部 0 字节 |
| `**`（让 PLC 跳过 BCC 校验）帧、DTR/RTS 四种组合、连发 72 字节试驱动攒包 | 全部 0 字节 |

端口本身是好的（`SerialPort.Open/Write` 成功、`BytesToWrite` 归零），PLC 也活着（Remote RUN），
但这条 USB 口在 PLC 侧被当作 **C-NET 编程口**；MEWTOCOL-COM 的 ASCII 帧不在它的解析范围内。
FP‑XH 通信篇 1.1.2 的「通信端口对应功能一览表」只列 COM0～COM4，也印证 USB 口不是 MEWTOCOL 口
（旧款 FP‑X 才有“USB 与 COM2 二选一”的说法）。

## 3. FPWIN 的「在线」为什么不能当只读通道用

在线 → 在线模式(L) 连上后必然弹 `进入在线`，只给两个按钮：

1. **将程序代码和配置下载到 PLC** —— PLC 会被切到 PROG 模式，程序被覆盖；
2. **在 RUN 模式时只向 PLC 下载差分数据** —— 同样是写 PLC，且提示「PLC 和项目中没有可用的有效元数据，
   无法检测系统地址变化，可能引起无法预测的程序运行结果」；

外加 `取消(&C)`：点了就**掉线**（状态栏 `PLC: OK` 立刻消失）。没有“只读在线/只监视”的入口。
所以不用它当生产只读通道；要监视就得先让**工程和 PLC 程序一致**（走下面的路线 A）。

另外：工程程序和 PLC 里的不一致时，即使硬点确定进监控，变量地址解释也可能是错的（FPWIN 会先弹
「PLC中的'程序代码'类型不同」的警告）。

## 4. 下次怎么接（按推荐顺序）

**A. 从 PLC 上载程序（只读 PLC，安全）→ 再监视**
1. 复制一份工程副本（别覆盖原工程），用 FPWIN 打开副本；
2. 在线 → **从PLC中上载程序和配置(P)**（在线菜单第 9 项；方向是 PLC→PC，不改 PLC）；
3. 上载完成后 在线 → 在线模式 → 此时工程与 PLC 一致，`进入在线` 的下载提示即可安全取消/不会再弹；
4. 监控 → **监控值(M)** 加设备（DT0、X0…）读实时值；监控 → **PLC状态(P)** 读 CPU 型号/版本/RUN/错误码。

**B. 把 PLC 端口改成 MEWTOCOL（computer link）** —— 最干净，改完 `fpwin_plc_*` 直接可用
- PLC 侧：把要用的 COM 口模式设为 computer link、站号 1、波特率/格式与命令一致；
- 本机：`node tools\plc.js probe --serial COMx` → `status` → `read --dt 0:8 --x 0:8`；
- 注意 USB 口（COM6）即使改模式也未必支持 MEWTOCOL（见 §2），优先用 **RS232C COM0 + USB‑RS232 转换器**。

**C. 以太网** —— FP‑XH 带以太网的机型插网线即可
- `node tools\plc.js probe --host <PLC_IP>`（MEWTOCOL over TCP 5007，一般开箱可用）；
- 这条不依赖任何 COM 口模式，最省事。

## 5. 现成的自动化积木（都在仓库里，省得重写）

| 能力 | 位置 |
|---|---|
| 启/关 FPWIN、开工程、保底强关 | `lib/ide.js` 的 `openProject/closeProject/closeApp` |
| 菜单导航（**必须一次 SendInput 发完**：分两次会被 `Activate` 关掉已弹出的菜单） | `lib/ide.js` 的 `sendMenu` |
| 对话框按标题点按钮 / 按标题发键 | `ideauto.ps1 -Mode dlgclick/dlqkey -DlgTitle '<正则>'` |
| 枚举对话框控件（含 AutomationId/坐标） | `ideauto.ps1 -Mode uifind -DlgTitle '<正则>'` |
| 按 AutomationId 点击 / 写值 | `ideauto.ps1 -Mode uiaclick/uiaset` |
| 读下拉框当前项（C-NET 端口/波特率等） | Win32 `CB_GETCURSEL/CB_GETLBTEXT`（见本文 §1 的取法） |
| 写 PowerShell 脚本必须存 **UTF‑8 BOM** | 否则 5.1 把中文读成乱码，按钮文本全对不上 |

## 6. 一句话结论

COM6 上的 PLC **是通的**（C‑NET、9600 8O1、Remote RUN），但**不是 MEWTOCOL 通道**；
要读值，要么上载程序后用 FPWIN 监视（路线 A），要么把 PLC 换成 COM0/以太网走 MEWTOCOL（路线 B/C）。
