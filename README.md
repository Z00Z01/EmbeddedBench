# Embedded Bench

A DSH plugin that gives the agent a bench: serial ports, device snapshots and
toolchain detection, so debugging hardware does not depend on screenshots.

## Install

```powershell
dsh plugin add D:\Code\Codeworks\EmbeddedBench
# or from the GUI: plugin_manager action=install_bundle target=<abs path>
```

Restart DSH when prompted, then check the tools with `bench_ports`.

## Tools

- `bench_ports` — serial ports with USB identity and device type
- `bench_devices` — ports plus adb/hdc/openocd/esptool/arduino-cli/… on PATH
- `bench_recipes` — `bench.yml` adapter rules: console baud + reset/flash commands per VID/PID
- `bench_serial_open` / `bench_serial_tail` / `bench_serial_wait` / `bench_serial_cmd` / `bench_serial_script` / `bench_serial_save` / `bench_serial_send` / `bench_serial_close` — background line capture, regex filter, prompt waiting, multi-step scripts, write, log archive
- `bench_modbus` — decode a Modbus RTU frame (hex) with CRC check and exception text
- `bench_serial_send` accepts `hex` for raw binary frames (Modbus RTU), `text` for interactive consoles
- `bench_serial_reset` — pulse RTS to reboot the board and wait for a fresh boot banner (board dependent)
- `bench_reset` — run a bench.yml recipe's reset command (dry-run unless `confirm:true`)
- `bench_flash` — build a flashing command for esptool/st-flash/rkdeveloptool/dfu-util (dry-run unless `confirm:true`)

`bench_serial_tail` also reports `notable` lines (panic/assert/fail/error/timeout/…); those are appended to `%TEMP%\embedded-bench\tee\<alias>.log` so a crash trail survives the 2000-line ring buffer.

## Operator page

While DSH is running, open `<GUI origin>/bench/` (for example
`http://127.0.0.1:55769/bench/`) to pick a port, watch lines with the agent,
filter by regex and send text. The page and the agent share the same
sessions, so a port can only be attached once.

JSON API (same origin, no auth, local only):

- `GET /bench/api/state?lines=200`
- `POST /bench/api/open` `{port, baud, alias}`
- `POST /bench/api/send` `{alias, text, appendNewline}`
- `POST /bench/api/close` `{alias}`

## Design

See [docs/DETAIL.md](docs/DETAIL.md). Serial I/O runs through a PowerShell
child process (no native module), and writes go through a spool directory so a
single exclusive handle is enough.
