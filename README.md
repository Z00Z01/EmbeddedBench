# Embedded Bench

A DSH plugin that gives the agent a bench: serial ports, device snapshots and
toolchain detection, so debugging hardware does not depend on screenshots.

Runs on Windows (PowerShell 5.1+ and `System.IO.Ports`). Board-specific quirks
live in `bench.yml`, not in code.

## Install

From this repository:

```powershell
dsh plugin add git+https://github.com/Z00Z01/EmbeddedBench.git
```

From a local checkout while developing:

```powershell
dsh plugin add D:\Code\Codeworks\EmbeddedBench
# or from the GUI: plugin_manager action=install_bundle target=<abs path>
```

Restart DSH when prompted, then check the tools with `bench_ports`.

## Add it to the plugin market

DSH's Discover page reads **plugin indexes** — a JSON file (in a repo or served
over HTTPS) that lists bundles. This repo ships one at `market/index.json`, so
you can add the repo itself as an index:

`Settings → Plugins → Discover → Add index` and paste

```text
git+https://github.com/Z00Z01/EmbeddedBench.git?path=market%2Findex.json
```

The index pins an exact commit, so installs are reproducible; bumping the version
means committing the new code, then updating the pinned commit in
`market/index.json`. The file format is documented in `market/index.json`'s
sibling notes and validated with `@deepseek-ai/dsh-plugin-market-index`.

### Release checklist

1. Bump `version` in `package.json` and add the same version to `market/index.json`.
2. Commit, then copy the full commit SHA into the version's `source.commit`
   (and point `icon` at that commit if it changed).
3. Commit the index; `publishTimestamp` is the code commit's `git log -1 --format=%ct`.
4. Verify before tagging: add the index in Discover and confirm the entry renders
   and offers `install`; a malformed document is reported next to the index URL.

## Configuration

`bench.yml` is per-machine and git-ignored. Copy the template once:

```powershell
Copy-Item bench.yml.example bench.yml
```

Then keep only the adapters you own; the `settings:` paths are examples.

## Tools

- `bench_ports` — serial ports with USB identity and device type
- `bench_devices` — ports plus adb/hdc/openocd/esptool/arduino-cli/… on PATH
- `bench_recipes` — `bench.yml` adapter rules: console baud + reset/flash commands per VID/PID
- `bench_serial_open` / `bench_serial_tail` / `bench_serial_wait` / `bench_serial_cmd` / `bench_serial_script` / `bench_serial_save` / `bench_serial_send` / `bench_serial_close` — background line capture, regex filter, prompt waiting, multi-step scripts, write, log archive
- `bench_modbus` — decode a Modbus RTU frame (hex) with CRC check and exception text
- `bench_serial_send` accepts `hex` for raw binary frames (Modbus RTU), `text` for interactive consoles
- `bench_serial_reset` — pulse RTS or DTR (`line`, `invert`, `holdMs`) to reboot the board and wait for a fresh boot banner (board dependent)
- `bench_reset` — run a bench.yml recipe's reset command (dry-run unless `confirm:true`)
- `bench_flash` — build a flashing command for esptool/st-flash/rkdeveloptool/dfu-util (dry-run unless `confirm:true`)

`bench_serial_tail` also reports `notable` lines (panic/assert/fail/error/timeout/…); those are appended to `%TEMP%\embedded-bench\tee\<alias>.log` so a crash trail survives the 2000-line ring buffer.

## Adapter model (keep board quirks out of code)

`bench.yml` holds this machine's rules; `bench.yml.example` is the template with
six common adapters (CP210x, CH340, CH9102, ST-Link, ESP32-S3 USB-JTAG, generic)
and the field reference. Copy the entries you need.

Nothing in `index.js` is board specific; differences are data in `bench.yml` plus tool arguments:

| Difference | Where |
| --- | --- |
| USB identity → board name / baud / reset / flash hint | `bench.yml` `devices:` (VID/PID/vids matching) |
| Tool paths (adb/hdc/…) | `bench.yml` `settings:` — merged into `bench_devices` and prepended to PATH |
| Reset method | `bench_serial_reset` `line` (rts/dtr), `invert`, `holdMs`; or `bench_reset` running the recipe's `reset` command (adb reboot, openocd, esptool run…) |
| Flashing | `bench_flash` tools + `extraArgs`; a recipe's `flash` string is a suggestion only |
| Serial parameters | `bench_serial_open` `port`/`baud`; `bench_recipes` gives the recommended baud |

Adding a board = one `bench.yml` rule plus the right tool arguments. No code change.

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
