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
- `bench_serial_open` / `bench_serial_tail` / `bench_serial_send` / `bench_serial_close` — background line capture, regex filter, write

## Design

See [docs/DETAIL.md](docs/DETAIL.md). Serial I/O runs through a PowerShell
child process (no native module), and writes go through a spool directory so a
single exclusive handle is enough.
