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

## 下一轮

1. Client 悬浮条：串口选择 + 最近行 + 发送框（`conversation.composer.dock`）。
2. `bench.yml` 适配器：VID/PID 自动匹配烧录命令。
3. 触发词 tee：出现 `panic`/`assert`/`Fail` 自动落盘并在对话中提示。
