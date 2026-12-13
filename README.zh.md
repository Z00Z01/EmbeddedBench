# Embedded Bench（嵌入式工作台）

给 DSH 加一张“实验台”的插件：串口、设备快照与工具链探测，让调试硬件不再依赖截图。

目前运行在 Windows（PowerShell 5.1+ 与 `System.IO.Ports`）。板卡差异放在 `bench.yml` 里，不进代码。

[English](README.md) · 简体中文

## 安装

从仓库安装：

```powershell
dsh plugin add git+https://github.com/Z00Z01/EmbeddedBench.git
```

本地开发时从目录安装：

```powershell
dsh plugin add D:\Code\Codeworks\EmbeddedBench
# 或在界面里：plugin_manager action=install_bundle target=<绝对路径>
```

按提示重启 DSH，然后用 `bench_ports` 检查工具是否就绪。

## 加入插件市场

DSH 的“发现”页读取的是**插件索引**——一个 JSON 文件（放在仓库里或通过 HTTPS 提供），里面列出各个 bundle。本仓库自带一份 `market/index.json`，所以可以直接把仓库本身作为索引：

`设置 → 插件 → 发现 → 添加索引`，粘贴：

```text
git+https://github.com/Z00Z01/EmbeddedBench.git?path=market%2Findex.json
```

索引会锁定到具体 commit，安装结果可复现；升级时先提交代码，再更新 `market/index.json` 里锁定的 commit。文件格式见 `market/index.json` 同目录的说明，并用 `@deepseek-ai/dsh-plugin-market-index` 校验。

### 发布清单

1. 改 `package.json` 里的 `version`，并把同一版本写进 `market/index.json`。
2. 提交，然后把完整 commit SHA 填进该版本的 `source.commit`（`icon` 有变化也要指向该 commit）。
3. 提交索引；`publishTimestamp` 取代码提交的 `git log -1 --format=%ct`。
4. 打 tag 前先在“发现”里添加索引验证：条目能正常渲染、能点 `install`；格式错误会显示在索引 URL 旁边。

## 配置

`bench.yml` 是每台机器自己的配置，已被 git 忽略。先复制模板：

```powershell
Copy-Item bench.yml.example bench.yml
```

然后只保留你实际使用的适配器；`settings:` 里的路径只是示例。

## 工具

- `bench_ports` — 列出串口，带 USB 标识与设备类型
- `bench_devices` — 串口，外加 PATH 上的 adb/hdc/openocd/esptool/arduino-cli/…
- `bench_recipes` — `bench.yml` 里的适配器规则：按 VID/PID 给出控制台波特率与复位/烧录命令
- `bench_probe` — 识别未知板卡：打开端口（或复用已开会话），发送换行，抓取开头几行并匹配 `banner` 正则
- `bench_serial_open` / `bench_serial_tail` / `bench_serial_wait` / `bench_serial_cmd` / `bench_serial_script` / `bench_serial_save` / `bench_serial_send` / `bench_serial_close` — 后台按行抓取、正则过滤、等待提示符、多步脚本、写入、日志归档
- `bench_modbus` — 解码一帧 Modbus RTU（hex），校验 CRC 并解释异常码
- `bench_serial_send` 支持 `hex` 发送原始二进制帧（Modbus RTU），`text` 用于交互式控制台
- `bench_serial_reset` — 脉冲 RTS 或 DTR（`line`、`invert`、`holdMs`）重启板卡，并等待新的启动横幅（是否生效取决于接线）
- `bench_reset` — 执行 `bench.yml` 配方里的复位命令（默认 dry-run，`confirm:true` 才执行）
- `bench_flash` — 为 esptool/st-flash/rkdeveloptool/dfu-util 拼出烧录命令（默认 dry-run，`confirm:true` 才执行）

会话会一直保持到关闭；但如果适配器被拔掉也能发现：串口进程退出后，`bench_serial_tail` 会显示 `closed` 及原因，`bench_serial_wait` 立即返回而不是等到超时，`bench_serial_send` 报错并提示重新打开。用同一别名重新打开会重建读取进程；适配器还在重新枚举时，给 `bench_serial_open` 传 `retries`。

`bench_serial_tail` 还会标出 `notable` 行（panic/assert/fail/error/timeout/…），这些行会追加到 `%TEMP%\embedded-bench\tee\<alias>.log`，即使 2000 行的环形缓冲被冲掉，崩溃现场也还在。

## 适配器模型（把板卡怪癖留在配置里）

`bench.yml` 保存本机的规则；`bench.yml.example` 是模板，含六种常见适配器（CP210x、CH340、CH9102、ST-Link、ESP32-S3 USB-JTAG、通用）以及字段说明。按需复制条目即可。

`index.js` 里没有任何板卡相关逻辑；差异都是 `bench.yml` 里的数据加上工具参数：

| 差异 | 位置 |
| --- | --- |
| USB 标识 → 板卡名 / 波特率 / 复位 / 烧录提示 | `bench.yml` 的 `devices:`（`vid`/`pid`、`vids`，可选 `serial`/`location`） |
| 工具路径（adb/hdc/…） | `bench.yml` 的 `settings:` — 会合并进 `bench_devices` 并前置到 PATH |
| 复位方式 | `bench_serial_reset` 的 `line`（rts/dtr）、`invert`、`holdMs`；或 `bench_reset` 执行配方里的 `reset` 命令（adb reboot、openocd、esptool run…） |
| 烧录 | `bench_flash` 的工具 + `extraArgs`；配方里的 `flash` 字符串只是建议 |
| 串口参数 | `bench_serial_open` 的 `port`/`baud`；`bench_recipes` 给出推荐波特率 |

新增一块板 = 一条 `bench.yml` 规则 + 正确的工具参数，不用改代码。

### 端口是怎么识别的

`bench_ports` 的每一行来自 Windows 的 USB 枚举注册表，而不是 COM 号：

1. `HKLM\SYSTEM\CurrentControlSet\Enum\USB` 下的 `VID_xxxx&PID_yyyy` 给出厂商/产品，适配器驱动实例给出 `PortName`。
2. 实例键最接近“这个具体的转接头”：烧了序列号的适配器用它作键，便宜的克隆件则用端口路径键，例如 `6&2a3d4b5&0&0000`。
3. 因此每行同时带 `serial`（换插槽也稳定）和 `location`（只在插同一插槽时稳定），配方可以先用二者缩小范围，再回退到 VID/PID。

几个值得知道的后果：

- 两个一模一样的 CH340 VID/PID 完全相同；用 `serial:` 固定其中一个，否则配方会把两个端口都列出来。
- 虚拟串口（主板 COM1、蓝牙 SPP）没有 USB 标识，只能匹配 `vids: '*'`。
- 同一厂商给多块板用同一个 VID/PID（ESP32 模块常见）时，USB 层分不出来；这时靠启动横幅识别（`bench_serial_open` + `bench_serial_tail`）。

## 操作页面

DSH 运行时打开 `<GUI 地址>/bench/`（例如 `http://127.0.0.1:55769/bench/`），可以选端口、和助手一起看输出、用正则过滤、发送文本。页面和助手共用同一批会话，所以同一个端口只会被占用一次。

JSON API（同源、无鉴权、仅本机）：

- `GET /bench/api/state?lines=200`
- `POST /bench/api/open` `{port, baud, alias}`
- `POST /bench/api/send` `{alias, text, appendNewline}`
- `POST /bench/api/close` `{alias}`

## 重启后仍在

每个会话把最近 240 行保存在 `%TEMP%\embedded-bench\spool\<alias>\state.json`，每 40 行、关闭时和插件卸载时写入。DSH 重启后，工作台会把这些标签以 `closed` 状态列出来，尾部内容还在，启动日志或崩溃现场不会随进程一起丢。点该标签上的 **连接** 会用同一别名重新打开端口并清空缓冲；启动 DSH 前设置 `EMBEDDED_BENCH_PURGE=1` 可以清空这些暂存。

## 设计

见 [docs/DETAIL.md](docs/DETAIL.md)。串口 I/O 走 PowerShell 子进程（不用原生模块），写入走暂存目录，因此只需要一个独占句柄。

## 测试

```powershell
node --test test/*.test.mjs
```

测试覆盖 `bench.yml` 解析（包括“设备写在 `settings:` 之前”的情况）、适配器匹配（`vid`/`vids`/`serial`/`location`/通配符）以及 Modbus CRC 与帧解析。CI 在 Node 20 上跑同一命令。仅 Windows 可用的串口路径靠真实板卡手工验证。
