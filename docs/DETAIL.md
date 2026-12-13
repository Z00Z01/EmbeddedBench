# Embedded Bench — 详细设计（v0.1，Host 先行）

## 要解决的问题

嵌入式开发里，人和助手共同的瓶颈不是"写代码"，而是**感知与操作**：

1. 串口输出只有人能看见，助手只能靠人粘贴截图/文本；
2. 烧录、调试器、telnet、adb 命令每次临时拼，换块板就重来；
3. 开发板状态（端口、进程、网络、已装工具）散落在多个窗口；
4. 排查中见过的现象没有沉淀，下次从零开始。

## 本版本范围

- `bench_ports`：枚举串口 + USB vid/pid + 设备类型（CH340/CH9102/CP210x/ST-Link/ESP32-S3 等）。
- `bench_devices`：串口 + 本机工具链探测（adb/hdc/openocd/esptool/arduino-cli/arm-none-eabi-gcc…）。
- `bench_serial_open/tail/send/close`：后台持续接收、按行缓冲（2000 行环形）、正则过滤、UTF-8 写入。

不在本版：Client 页面、适配器（bench.yml 构建/烧录命令）、触发词 tee、协议探针。

## 串口实现

不使用原生模块（避免 Electron ABI 重编译）。每个会话启动一个 PowerShell 子进程：

- `scripts/tail.ps1` 持有 `System.IO.Ports.SerialPort`，`ReadExisting()` 循环读，stdout 输出 UTF-8；
- 发送不二次打开端口：插件把 base64 写进 spool 目录（原子 rename），子进程轮询目录并写入串口；
- 端口拔出时 `ReadExisting` 抛异常 → 子进程退出 → 会话标记 `closed/error`；
- 插件 dispose 时杀掉所有子进程并清理 spool。

## 工具契约

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `bench_ports` | – | `ports[]`：port/device/manufacturer/vid/pid/type |
| `bench_devices` | – | `platform`、`ports[]`、`tools[]` |
| `bench_serial_open` | port, baud=115200, alias? | alias/port/baud/status |
| `bench_serial_tail` | alias?, lines=40, filter? | lines[]（带时间戳）、total、matched |
| `bench_serial_send` | alias?, text, appendNewline=true | bytes |
| `bench_serial_close` | alias? | closed[] |

## 已知限制

- 仅 Windows（PowerShell 5.1 + System.IO.Ports）；Linux/macOS 需换 pyserial 实现。
- 端口独占：同一端口不能同时被 PuTTY/XCOM 占用；打开失败会返回系统错误原文。
- 行切分按 `\r?\n`；二进制协议请用后续的协议探针，不要用 tail。
- 发送无回显确认，写成功不代表设备收到；用 `bench_serial_tail` 复核。

## 实测记录（RK3588 / ELF 2，2026-12-13）

- `bench_ports` → `COM7  CP210x USB-UART`，115200 8N1；同板 adb 在线（`6a6926e06c2def0b`）。
- `bench_serial_send` 空行唤醒控制台 → `bench_serial_tail` 读到 `elf2-buildroot login:`；输入 `root` 与错误密码返回 `Login incorrect`，证明双向链路通。
- `adb reboot` 后一次性抓到 1400+ 行启动日志（内核 4–11 s、`Welcome to ELF 2 Board`、登录提示）。
- 顺带暴露硬件状态：`ov13855 3-0036: Unexpected sensor id(000000), ret(-5)`、`dw9763 ... -5` → 摄像头未识别；`rk-pcie ... PCIe Link Fail` 为未插 M.2 的正常噪声。

## 操作页与 JSON API

`<GUI origin>/bench/`：端口/波特率、连接、实时行、正则过滤、发送框；1 s 轮询，和助手共用同一批会话。API：`GET /bench/api/state`、`POST /bench/api/open|send|close`。注意 `webServer` 的 `resource` 路由只服务 GET/HEAD，POST 必须走 `handler` 路由。

## Client 悬浮条（v0.2）

`client.js` 注册到 `conversation.composer.dock`：端口下拉、波特率、连接/断开、最后一行、发送框、跳转完整页；`package.json` 已加 `dsh.client` 与 `./client` 导出。在 asar 安装版中 Client 产物随 Web 构建生成，刷新页面不可见时需重启 DSH 或经 `dev:web` 重建。

## 适配器与触发词（v0.3）

- `bench.yml`：`devices:` 列表，每条规则按 `vid`（或 `vids: "10c4,1a86"`）+ `pid`（`*` 通配）匹配串口，给出 `baud`、`reset`、`flash`。插件内置一个只认该 YAML 子集的小解析器（无第三方依赖），文件每次调用时重读，改完立即生效。
- `bench_recipes` 工具：不带 `id` 时只返回“当前已接入串口能匹配到”的规则；带 `id` 返回该条。规则只作建议，不自动执行。
- 实测：COM7（CP210x）命中 `rk3588-console` 与兜底 `serial-console`，115200。
- 触发词 tee：行内出现 `panic/assert/fail/error/timeout/watchdog/segfault/oops/fatal` 时，追加写入 `%TEMP%\embedded-bench\tee\<alias>.log`，`bench_serial_tail` 返回 `notables` 计数与文件路径。实测发送 `Kernel panic - not syncing: bench tee self-test` 后，tee 文件出现带 ISO 时间戳的同一行。

## 交互原语与工具探测（v0.4）

- `bench_serial_wait`：正则等待（先查最近 50 行缓冲，命中立即返回；否则挂进位器，行到达即唤醒），超时返回 `matched:false` + 最近上下文。实测 `login:` 命中 0 ms，故意不存在的模式 1202 ms 超时并带回 4 行现场。
- `bench_serial_cmd`：一行写入 + 等待合并，`{command:"", expect:"login:"}` 实测 37 ms 命中。
- `bench.yml` 新增 `settings:` 平铺映射（如 `adb`、`hdc` 绝对路径），`bench_devices` 会把真实存在的配置工具并入 PATH 探测结果；实测 `toolchains: python, adb, hdc`。

## 归档与协议（v0.5）

- `bench_serial_save`：把会话缓冲（全部或末尾 N 行）写成 UTF-8 日志，行首 ISO 时间戳；默认 `%TEMP%\embedded-bench\logs\<alias>-<stamp>.log`，可传 `path`。实测写入 `docs/logs/rk3588-serial.log`（4 行 / 179 B）。`docs/logs/` 已加进 `.gitignore`。
- `bench_modbus`：解析一条 Modbus RTU 帧（hex），校验 CRC-16/0xA001，输出功能码、寄存器/线圈或异常码。实测：
  - `01 03 00 00 00 0A C5 CD` → `read 10 register(s) from 0x0000`
  - `01 83 02 C0 F1` → `exception 2 (illegal data address)`
  - 篡改 CRC → `CRC mismatch (expected c5 cd)`

## 多步脚本（v0.6）

- `bench_serial_script`：按顺序执行 `{text, expect, timeoutMs}`，每步写完等正则命中再进入下一步；首次超时即停（`completed:false`），`continueOnTimeout` 可降级为继续；`dryRun` 只列计划不写串口。
- 实测（COM7 / rk3588）：
  - dryRun 两步 → `planned / planned, completed: true`
  - 单步等 `login:` → `ok 38 ms`
  - 首步等 `NoSuchPatternXYZ`（300 ms）→ `timeout, completed: false`，第二步未执行（安全停止）
- 用途：登录序列、`root`+口令、U-Boot 多级菜单、进 shell 后连跑几条命令；失败即停，避免把后续命令灌进错误状态。

## 烧录命令（v0.7）

- `bench_flash`：按工具生成烧录命令（`esptool` / `st-flash` / `rkdeveloptool` / `dfu-util`），默认 **dry-run** 只打印；只有 `confirm:true` 才检查文件存在并真正执行（超时 300 s，输出截尾）。
- 实测 dry-run：
  - `esptool.py --chip esp32s3 --port COM8 --baud 921600 write_flash 0x0 build/esp32_iotda.ino.bin`
  - `st-flash --reset write LabGuard.hex 0x08000000`
  - `rkdeveloptool wl 0x0 D:\Code\RK3588\update.img`
  - `dfu-util -D firmware.bin -a 0`
- 守卫实测：`confirm:true` + 不存在的文件 → `file not found: …（relative paths resolve against the DSH process cwd; prefer an absolute path）`；文件存在但工具不存在（本机无 esptool）→ `exit -1 / spawn esptool.py ENOENT`，不崩溃、不误写。
- `port` 未给时自动取当前唯一打开的串口会话端口。

## 十六进制发送（v0.8）

- `bench_serial_send` 新增 `hex`：按字节原样写串口（无自动换行），用于 Modbus RTU 请求、二进制帧；`text` 与 `hex` 二选一，非法 hex 直接报 `hex must be an even number of hex digits`。
- 实测：`hex:"0d"` → 板端 login 提示被换行唤醒（尾随 2 行 → `elf2-buildroot login:`，13 ms 命中）。
- 子进程本来就按字节写（`Write($bytes,0,len)`），所以二进制帧不会被 UTF-8 编码破坏。

## 网页端等待与 hex（v0.9）

- 操作页新增「等…」按钮：弹出正则输入（默认 `login:`），POST `/bench/api/wait`，结果回显在状态行（`命中 N ms：…` / `超时 15 s`）。
- `/bench/api/send` 也支持 `hex` 字段；实测 API 发 `\r\n` → `bytes:2`，随后 wait `login:` 命中（缓冲命中 0 ms，行文本 `\relf2-buildroot login:`）。
- 注意：插件热重载会清空会话与缓冲，重载后需重新 open；缓冲里已有的行才能 0 ms 命中。

## 复位（v1.0）

- `bench_reset {id}`：执行 bench.yml 里该 recipe 的 `reset` 命令，默认 dry-run，`confirm:true` 才跑（cmd.exe，超时 60 s）。
- 实测：`id:rk3588` → `adb reboot`（exit 0），板子约 5.8 s 后回到 `elf2-buildroot login:`（`bench_serial_wait` 命中）。
- 裸工具名解析：把 `bench.yml settings` 里的 adb/hdc 目录前置到 PATH，所以 `adb reboot` 不依赖系统 PATH（第一次实测正是因 PATH 无 adb 而失败，修复后通过）。
- 守卫：`id:rk3588-console`（reset 为空）→ 报 `recipe "rk3588-console" declares no reset command`，不猜；`id:stlink` dry-run 显示 `openocd … -c "init; reset; exit"`（顺带修了 YAML 双引号 `\"` 反转义）。
- 注意：`bench_devices` 的 toolchains 只报 PATH 里真实存在的工具（本机 python/adb/hdc）。

## 多会话看板（v1.1）

- 操作页改为多会话：顶部一行是会话标签页（状态点 + alias + 端口），每个会话独立缓冲；点标签切换终端视图，发送/等待/断开都作用于当前标签。
- `/bench/api/state` 本就返回全部会话与各自 lines，页面按所选 alias 渲染；会话列表为空或所选 alias 消失时自动回落到第一个。
- 实测：单串口下打开 `COM7` 标签显示「0 行 / 暂无匹配行」，状态行 `COM7 @ COM7 · open`；关闭 `rk3588` 再以 `COM7` 打开，接口返回 `{"closed":["rk3588"]}`、`{"alias":"COM7","status":"open","reopened":true}`。
- 限制：本机只有一个 USB-UART，多标签的并行数据流未做双设备实测；逻辑上每个会话独立 spool/缓冲，互不共享。

## 复位脉冲与双会话实测（v1.2）

- `bench_serial_reset {alias}`：向子进程 spool 写 `!reset`，`tail.ps1` 轮询到后拉低/释放 RTS（esptool 风格 EN 复位），随后等待新出现的启动横幅（`waitFor(..., fromIndex)`，不吃旧缓冲）。
- ESP32（COM8, CH9102）实测两次：各约 150 ms 后拿到新的 `rst:0x1 (POWERON_RESET),boot:0x13 …`；第二次不再 0 ms 命中旧行，证明等待的是新输出、RTS 确实触发重启。
- RK3588（COM7, CP210x）实测：脉冲后 15 s 无横幅 → 该板 RTS 未接复位（复位仍用 `bench_reset {id:rk3588}` 的 `adb reboot`）。结论写在这：RTS 复位是板级相关，不是通用保证。
- 双会话：COM8(esp32) + COM7(rk3588) 同时打开，标签页各自计数（32 行 / 独立缓冲），`?alias=esp32` 深链直接落在 ESP32 标签。

## 普适化（v1.3）

- 复位脉冲改成控制 JSON：`!reset` 文件里写 `{rts|dtr, holdMs, releaseDtr, releaseRts}`，`tail.ps1` 解析后按任意 线/RTS/DTR、任意电平、任意保持时长执行；工具参数 `line`、`invert`、`holdMs` 暴露给调用方。
- 这样板卡差异全部落在参数/配置：`bench.yml` 决定 VID/PID→波特率/复位命令；`bench_serial_reset` 决定脉冲哪根线、什么极性；`bench_reset` 走 recipe 命令。`index.js` 里没有“ESP32/RK3588/STM32”分支。
- 实测（ESP32，COM8）：JSON 协议复位仍约 183 ms 拿到新 `rst:0x1 …` 横幅。
- `bench.yml` 注释标明 `settings` 是本机路径示例，换机器只改这里；README 增补「适配新板卡（不写代码）」表。

## 模板拆分（v1.4）

- `bench.yml.example`：六种通用适配器（CP210x / CH340 / CH9102 / ST-Link / ESP32-S3 USB-JTAG / 兜底）+ 字段说明；空 `bench.yml` 也能用，只是没有提示。
- 实际 `bench.yml` 只留本机三块：`rk3588-console`(10C4:EA60)、`esp32`(1A86:55D4)、`ch340-uart`(1A86:7523)、`serial-console` 兜底；ESP32 不写 `reset`，复位交给 `bench_serial_reset` 拉 RTS。
- 校验：`bench_recipes` 对 COM7/COM8 分别命中 `rk3588-console`、`esp32`，兜底同时覆盖两者。

## 下一轮

1. `bench.yml` 适配器：VID/PID 自动匹配烧录/复位命令（ST-Link、esptool、rkdeveloptool）。
2. 触发词 tee：出现 `panic`/`assert`/`Fail` 自动落盘并在对话中提示。
3. 协议探针：按帧解析 Modbus/自定义二进制，替代纯文本 tail。
