/**
 * Embedded Bench (host half).
 *
 * Gives the agent eyes and hands on the bench:
 *  - bench_ports         enumerate serial ports with their USB identity
 *  - bench_devices       serial ports + detected embedded toolchains
 *  - bench_serial_open   attach to a port and start buffering lines
 *  - bench_serial_tail   read recent lines (optionally filtered)
 *  - bench_serial_send   write text/bytes to the attached port
 *  - bench_serial_close  detach
 *
 * Also serves a small operator page at /bench/ plus a JSON API under
 * /bench/api/ so a human can watch and drive the same sessions.
 *
 * Serial I/O is delegated to a PowerShell child that owns the
 * System.IO.Ports.SerialPort handle; the plugin never imports a native
 * module. Outbound bytes travel through a spool directory the child polls,
 * so sending does not need a second (exclusive) handle on the port.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'embedded-bench'
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PS = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'
const PORTS_SCRIPT = path.join(HERE, 'scripts', 'ports.ps1')
const TOOLS_SCRIPT = path.join(HERE, 'scripts', 'tools.ps1')
const TAIL_SCRIPT = path.join(HERE, 'scripts', 'tail.ps1')

const MAX_LINES = 2000
const TRIGGER_RE = /\b(panic|assert(ed|ion)?|fail(ed|ure)?|error|timeout|watchdog|segfault|oops|fatal)\b/i
const PORT_RE = /^(COM\d{1,3}|\/dev\/tty[A-Za-z0-9._-]+)$/

/** USB identity -> short device type; unknown devices fall back to the PnP name. */
const USB_TYPES = [
  { vid: '1A86', pid: '7523', type: 'CH340 USB-UART' },
  { vid: '1A86', pid: '55D4', type: 'CH9102 USB-UART' },
  { vid: '10C4', pid: 'EA60', type: 'CP210x USB-UART' },
  { vid: '0403', pid: '6001', type: 'FT232 USB-UART' },
  { vid: '0403', pid: '6015', type: 'FT231X USB-UART' },
  { vid: '0483', pid: '374B', type: 'ST-Link V2 (STMicro)' },
  { vid: '0483', pid: '374E', type: 'ST-Link V2-1 (STMicro)' },
  { vid: '303A', pid: '1001', type: 'ESP32-S USB-JTAG' },
  { vid: '2E8A', pid: '000A', type: 'Raspberry Pi Pico' },
  { vid: '2341', pid: '0043', type: 'Arduino Uno' },
  { vid: '2207', pid: '*', type: 'Rockchip (RK loader/adb)' },
]

function deviceType(vid, pid, fallback) {
  if (vid) {
    const hit = USB_TYPES.find((u) => u.vid === vid.toUpperCase() && (u.pid === '*' || u.pid === (pid ?? '').toUpperCase()))
    if (hit) return hit.type
  }
  return fallback || 'unknown serial device'
}

/** Minimal parser for the bench.yml subset: `devices:` list of flat maps, optional `settings:` flat map. */
function parseBenchYml(text) {
  const devices = []
  const settings = {}
  let section = null
  let current = null
  const unquote = (raw) => {
    const value = String(raw).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) return value.slice(1, -1)
    return value
  }
  for (const raw of String(text).split(/\r?\n/)) {
    const body = raw.trim()
    if (!body || body.startsWith('#')) continue
    const indent = raw.match(/^\s*/)[0].length
    if (indent === 0 && body.endsWith(':')) {
      if (current) { devices.push(current); current = null }
      section = body.slice(0, -1).trim()
      continue
    }
    if (section === 'settings') {
      const colon = body.indexOf(':')
      if (colon > 0) settings[body.slice(0, colon).trim()] = unquote(body.slice(colon + 1))
      continue
    }
    if (section !== 'devices') continue
    if (body.startsWith('- ')) {
      if (current) devices.push(current)
      current = {}
      const rest = body.slice(2).trim()
      const colon = rest.indexOf(':')
      if (colon > 0) current[rest.slice(0, colon).trim()] = unquote(rest.slice(colon + 1))
      continue
    }
    if (!current) continue
    const colon = body.indexOf(':')
    if (colon <= 0) continue
    current[body.slice(0, colon).trim()] = unquote(body.slice(colon + 1))
  }
  if (current) devices.push(current)
  return { devices, settings }
}

/** bench.yml rules, read once per call so operators can edit it live. */
function loadBench() {
  const file = path.join(HERE, 'bench.yml')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { devices: [], settings: {}, warning: '' }
    const warning = `bench.yml unreadable: ${error.message}`
    console.warn(`[embedded-bench] ${warning}`)
    return { devices: [], settings: {}, warning }
  }
  try {
    const parsed = parseBenchYml(text)
    const kept = parsed.devices.filter((device) => String(device.id ?? '').trim())
    const dropped = parsed.devices.length - kept.length
    if (dropped > 0) console.warn(`[embedded-bench] bench.yml: ${dropped} device(s) without an id were ignored`)
    const warning = dropped > 0 ? `${dropped} device(s) without an id were ignored` : ''
    return { devices: kept, settings: parsed.settings, warning }
  } catch (error) {
    const warning = `bench.yml parse failed: ${error.message}`
    console.warn(`[embedded-bench] ${warning}`)
    return { devices: [], settings: {}, warning }
  }
}

function recipeMatches(recipe, port) {
  const vids = String(recipe.vids ?? recipe.vid ?? '*').toUpperCase().split(',').map((v) => v.trim()).filter(Boolean)
  const pid = String(recipe.pid ?? '*').toUpperCase()
  const portVid = String(port.vid ?? '').toUpperCase()
  const portPid = String(port.pid ?? '').toUpperCase()
  const vidOk = portVid ? (vids.includes('*') || vids.includes(portVid)) : vids.includes('*')
  const pidOk = pid === '*' || pid === portPid
  const serialOk = !recipe.serial || String(port.serial ?? '').toLowerCase().includes(String(recipe.serial).toLowerCase())
  const locationOk = !recipe.location || String(port.location ?? '').toLowerCase().includes(String(recipe.location).toLowerCase())
  return vidOk && pidOk && serialOk && locationOk
}

function runPowerShell(script, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`powershell timed out after ${timeoutMs}ms: ${script}`))
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else reject(new Error(`powershell exited ${code}: ${(stderr || stdout).trim().slice(0, 800)}`))
    })
  })
}

const PORTS_TTL_MS = 1500
let portsCache = null

async function listPorts({ fresh = false } = {}) {
  if (!fresh && portsCache && Date.now() - portsCache.at < PORTS_TTL_MS) return portsCache.rows
  const stdout = await runPowerShell(PORTS_SCRIPT, [], { timeoutMs: 20000 })
  const text = stdout.trim()
  const parsed = text ? JSON.parse(text) : []
  const rows = (Array.isArray(parsed) ? parsed : [parsed])
    .filter((row) => row && typeof row.port === 'string' && row.port.length > 0)
    .map((row) => ({
      port: row.port,
      device: typeof row.device === 'string' ? row.device : '',
      manufacturer: typeof row.manufacturer === 'string' ? row.manufacturer : '',
      vid: row.vid ?? '',
      pid: row.pid ?? '',
      serial: typeof row.serial === 'string' ? row.serial : '',
      location: typeof row.location === 'string' ? row.location : '',
      type: deviceType(row.vid, row.pid, row.device),
    }))
  portsCache = { at: Date.now(), rows }
  return rows
}

async function detectTools() {
  const stdout = await runPowerShell(TOOLS_SCRIPT, [], { timeoutMs: 20000 })
  const text = stdout.trim()
  if (!text) return []
  const parsed = JSON.parse(text)
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows
    .filter((row) => row && typeof row.name === 'string')
    .map((row) => ({ name: row.name, path: row.path ?? '' }))
}

function now() { return Date.now() }

function makeSession(alias, port, baud, spoolDir) {
  const child = spawn(PS, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', TAIL_SCRIPT,
    '-Port', port, '-Baud', String(baud), '-SpoolDir', spoolDir,
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

  const session = {
    alias, port, baud, child, spoolDir,
    lines: [],
    partial: '',
    total: 0,
    notables: 0,
    waiters: new Set(),
    teeFile: path.join(tmpdir(), 'embedded-bench', 'tee', `${sanitize(alias)}.log`),
    status: 'starting',
    error: '',
    openedAt: now(),
    persistAt: 0,
  }

  const onData = (chunk) => {
    session.partial += chunk
    const parts = session.partial.split(/\r?\n/)
    session.partial = parts.pop() ?? ''
    for (const raw of parts) {
      const text = raw.replace(/\r$/, '')
      session.lines.push({ t: now(), text })
      session.total += 1
      if (TRIGGER_RE.test(text)) {
        session.notables += 1
        try {
          mkdirSync(path.dirname(session.teeFile), { recursive: true })
          writeFileSync(session.teeFile, `[${new Date().toISOString()}] ${text}\n`, { flag: 'a' })
        } catch { /* tee is best effort */ }
      }
      for (const waiter of session.waiters) {
        if (waiter.re.test(text)) waiter.settle({ matched: true, line: { t: now(), text } })
      }
    }
    if (session.lines.length > MAX_LINES) session.lines.splice(0, session.lines.length - MAX_LINES)
    if (session.total - session.persistAt >= 40) persistSession(session)
  }

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', onData)
  child.stderr.on('data', (chunk) => {
    const line = String(chunk).trim()
    if (!line) return
    if (line.startsWith('BENCH-READY')) { session.status = 'open'; return }
    if (line.startsWith('BENCH-ERROR')) { session.status = 'error'; session.error = line.slice('BENCH-ERROR'.length).trim() }
  })
  child.on('error', (error) => { session.status = 'error'; session.error = String(error.message) })
  child.on('close', (code) => {
    if (session.status !== 'error') session.status = code === 0 ? 'closed' : 'error'
    persistSession(session)
    settleWaiters(session, session.error || `serial process exited (${code})`)
  })

  return session
}

/**
 * A reader that exited can never match another line, so pending waits are
 * resolved now instead of burning their full timeout.
 */
function settleWaiters(session, reason) {
  session.error = reason
  for (const waiter of session.waiters) waiter.settle({ matched: false, line: { t: 0, text: '' } })
}

/** Keep the tail of a session on disk so a DSH restart can show it again. */
function persistSession(session) {
  if (!session.spoolDir) return
  session.persistAt = session.total
  try {
    writeFileSync(path.join(session.spoolDir, 'state.json'), JSON.stringify({
      alias: session.alias,
      port: session.port,
      baud: session.baud,
      updatedAt: now(),
      total: session.total,
      lines: session.lines.slice(-240),
    }))
  } catch { /* best effort: a missing tail is not worth failing a session */ }
}

/**
 * Rebuild read-only sessions for spool directories left by an earlier run.
 * They surface in the workbench as closed tabs with their last lines, so a
 * restart no longer throws the log away.
 */
export function restoreSessions(spoolRoot) {
  let entries = []
  try { entries = readdirSync(spoolRoot, { withFileTypes: true }) } catch { return [] }
  const restored = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(spoolRoot, entry.name)
    let state
    try { state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) } catch { continue }
    if (!state || typeof state.alias !== 'string' || !state.alias) continue
    const lines = Array.isArray(state.lines)
      ? state.lines.filter((line) => line && typeof line.text === 'string').slice(-240)
      : []
    restored.push({
      alias: state.alias,
      port: String(state.port ?? ''),
      baud: Number(state.baud) || 115200,
      child: null,
      spoolDir: dir,
      lines,
      partial: '',
      total: Number(state.total) || lines.length,
      notables: 0,
      waiters: new Set(),
      teeFile: path.join(tmpdir(), 'embedded-bench', 'tee', `${sanitize(state.alias)}.log`),
      status: 'closed',
      error: '上次运行遗留的会话；点「连接」可重新打开',
      openedAt: Number(state.updatedAt) || now(),
      persistAt: lines.length,
      restored: true,
    })
  }
  // One tab per physical port: earlier runs could leave several aliases for the same port.
  const byPort = new Map()
  for (const session of restored) {
    const key = session.port || `alias:${session.alias}`
    const current = byPort.get(key)
    if (!current) { byPort.set(key, session); continue }
    const fresher = session.total > current.total
    const plainAlias = session.alias === session.port && current.alias !== current.port
    if (fresher || (session.total === current.total && plainAlias)) byPort.set(key, session)
  }
  return [...byPort.values()]
}

function sendFile(spoolDir, bytes) {
  mkdirSync(spoolDir, { recursive: true })
  const fileName = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}.b64`
  const full = path.join(spoolDir, fileName)
  const tmp = `${full}.tmp`
  writeFileSync(tmp, Buffer.from(bytes).toString('base64'))
  // rename is atomic on the same volume; the child only sees complete files
  renameSync(tmp, full)
  return full
}

/** Queue one write through the existing port handle; shared by the tool and the HTTP API. */
function queueWrite(session, text, appendNewline = true) {
  const payload = String(text ?? '') + (appendNewline === false ? '' : '\r\n')
  if (payload.length === 0) throw new Error('nothing to send')
  return queueBytes(session, Buffer.from(payload, 'utf8'))
}

/** Queue raw bytes (hex frames, binary protocols) through the same handle. */
function queueBytes(session, bytes) {
  if (!bytes || bytes.length === 0) throw new Error('nothing to send')
  if (session.status === 'closed' || session.status === 'error') {
    throw new Error(`session "${session.alias}" is ${session.status} (${session.error || 'port detached'}); ` +
      `reopen it with bench_serial_open {alias:"${session.alias}", port:"${session.port}"}`)
  }
  sendFile(session.spoolDir, bytes)
  return { alias: session.alias, port: session.port, bytes: bytes.length }
}

function sanitize(alias) {
  return alias.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40)
}

/** Resolve on the first buffered or incoming line matching pattern; timeout resolves unmatched. */
function waitFor(session, pattern, timeoutMs, fromIndex = null) {
  const re = new RegExp(pattern, 'i')
  const recent = fromIndex === null ? session.lines.slice(-50) : session.lines.slice(Math.max(0, fromIndex))
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    if (re.test(recent[i].text)) return Promise.resolve({ matched: true, line: recent[i], elapsedMs: 0 })
  }
  return new Promise((resolve) => {
    const started = Date.now()
    const waiter = { re }
    const settle = (value) => {
      clearTimeout(timer)
      session.waiters.delete(waiter)
      resolve({ ...value, elapsedMs: Date.now() - started })
    }
    const timer = setTimeout(() => settle({ matched: false, line: { t: 0, text: '' } }), timeoutMs)
    waiter.settle = settle
    session.waiters.add(waiter)
  })
}

function renderLines(lines) {
  return lines.map((line) => `[${new Date(line.t).toLocaleTimeString('zh-CN', { hour12: false })}] ${line.text}`).join('\n')
}

/** Modbus RTU CRC-16 (poly 0xA001, init 0xFFFF), returned as the two wire bytes low-first. */
function modbusCrc(bytes) {
  let crc = 0xFFFF
  for (const byte of bytes) {
    crc ^= byte
    for (let i = 0; i < 8; i += 1) crc = crc & 1 ? (crc >> 1) ^ 0xA001 : crc >> 1
  }
  return [crc & 0xFF, (crc >> 8) & 0xFF]
}

const MODBUS_EXCEPTIONS = {
  1: 'illegal function', 2: 'illegal data address', 3: 'illegal data value',
  4: 'server device failure', 5: 'acknowledge', 6: 'server device busy',
  8: 'memory parity error', 10: 'gateway path unavailable', 11: 'gateway target failed to respond',
}

/** Decode one Modbus RTU frame (hex string) into a one-line human summary. */
function decodeModbus(hex) {
  const cleaned = String(hex).replace(/0x/gi, '').replace(/[\s,;:-]/g, '')
  if (!/^[0-9a-fA-F]+$/.test(cleaned) || cleaned.length < 8 || cleaned.length % 2 !== 0) {
    return { ok: false, crcOk: false, summary: 'not a hex byte string (need an even number of hex digits, at least 4 bytes)' }
  }
  const bytes = []
  for (let i = 0; i < cleaned.length; i += 2) bytes.push(parseInt(cleaned.slice(i, i + 2), 16))
  const [lo, hi] = modbusCrc(bytes.slice(0, -2))
  const crcOk = bytes[bytes.length - 2] === lo && bytes[bytes.length - 1] === hi
  const slave = bytes[0]
  const fc = bytes[1]
  const head = `slave ${slave}, fc 0x${fc.toString(16).padStart(2, '0')}`
  if (!crcOk) return { ok: false, crcOk: false, summary: `${head}: CRC mismatch (expected ${lo.toString(16)} ${hi.toString(16)})` }
  if (fc & 0x80) {
    const code = bytes[2]
    return { ok: true, crcOk: true, summary: `${head}: exception ${code} (${MODBUS_EXCEPTIONS[code] ?? 'unknown'})` }
  }
  const u16 = (i) => (bytes[i] << 8) | bytes[i + 1]
  if (fc === 3 || fc === 4) {
    if (bytes.length >= 5 && bytes[2] === bytes.length - 5) {
      const count = bytes[2] / 2
      const values = []
      for (let i = 0; i < count; i += 1) values.push(u16(3 + i * 2))
      return { ok: true, crcOk: true, summary: `${head}: response, ${count} register(s) = [${values.join(', ')}]` }
    }
    const address = u16(2)
    const quantity = u16(4)
    return { ok: true, crcOk: true, summary: `${head}: request, read ${quantity} register(s) from 0x${address.toString(16).padStart(4, '0')}` }
  }
  if (fc === 1 || fc === 2) {
    if (bytes.length >= 5 && bytes[2] === bytes.length - 5) {
      return { ok: true, crcOk: true, summary: `${head}: response, ${bytes[2]} byte(s) of ${fc === 1 ? 'coils' : 'discrete inputs'}` }
    }
    return { ok: true, crcOk: true, summary: `${head}: request, read ${u16(4)} ${fc === 1 ? 'coil' : 'discrete input'}(s) from 0x${u16(2).toString(16).padStart(4, '0')}` }
  }
  if (fc === 5) {
    const value = u16(4) === 0xFF00 ? 'ON' : 'OFF'
    return { ok: true, crcOk: true, summary: `${head}: write coil 0x${u16(2).toString(16).padStart(4, '0')} -> ${value}` }
  }
  if (fc === 6) {
    return { ok: true, crcOk: true, summary: `${head}: write register 0x${u16(2).toString(16).padStart(4, '0')} = ${u16(4)}` }
  }
  if (fc === 15 || fc === 16) {
    const address = u16(2)
    const quantity = u16(4)
    return { ok: true, crcOk: true, summary: `${head}: write ${quantity} ${fc === 16 ? 'register(s)' : 'coil(s)'} at 0x${address.toString(16).padStart(4, '0')}` }
  }
  return { ok: true, crcOk: true, summary: `${head}: ${bytes.length} bytes, payload ${bytes.slice(2, -2).map((b) => b.toString(16).padStart(2, '0')).join(' ')}` }
}

function buildFlashCommand(args) {
  const file = args.file ? String(args.file) : '<firmware>'
  const port = args.port ? String(args.port) : '<port>'
  const offset = String(args.offset ?? '0x0')
  const extra = Array.isArray(args.extraArgs) ? args.extraArgs.map(String) : []
  const baud = String(args.baud ?? 460800)
  switch (args.tool) {
    case 'esptool':
      return ['esptool.py', '--chip', String(args.chip ?? 'esp32'), '--port', port, '--baud', baud, 'write_flash', offset, file, ...extra]
    case 'st-flash':
      return ['st-flash', '--reset', 'write', file, offset, ...extra]
    case 'rkdeveloptool': {
      const mode = String(args.mode ?? 'wl')
      if (mode === 'db') return ['rkdeveloptool', 'db', file, ...extra]
      if (mode === 'ul') return ['rkdeveloptool', 'ul', file, ...extra]
      return ['rkdeveloptool', 'wl', offset, file, ...extra]
    }
    case 'dfu-util':
      return ['dfu-util', '-D', file, '-a', '0', ...extra]
    default:
      throw new Error(`unknown flash tool: ${args.tool}`)
  }
}

function runProcess(argv, timeoutMs, env) {
  return new Promise((resolve) => {
    let out = ''
    const child = spawn(argv[0], argv.slice(1), { windowsHide: true, env: env ?? process.env })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => { out += chunk })
    child.stderr?.on('data', (chunk) => { out += chunk })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, out: `${out}${error.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, out })
    })
  })
}

export function apply(ctx) {
  const sessions = new Map()
  const spoolRoot = path.join(tmpdir(), 'embedded-bench', 'spool')
  for (const session of restoreSessions(spoolRoot)) sessions.set(session.alias, session)

  const pick = (alias) => {
    if (alias && alias.length > 0) {
      const s = sessions.get(alias)
      if (!s) throw new Error(`no open serial session named "${alias}" (open: ${[...sessions.keys()].join(', ') || 'none'})`)
      return s
    }
    if (sessions.size === 1) return [...sessions.values()][0]
    if (sessions.size === 0) throw new Error('no serial session is open; call bench_serial_open first')
    throw new Error(`several sessions are open (${[...sessions.keys()].join(', ')}); pass alias`)
  }

  const closeSession = (session, keepSpool = false) => {
    persistSession(session)
    try { session.child.kill() } catch { /* already gone */ }
    sessions.delete(session.alias)
    // A tab the user closed must not come back on the next start. The spool is
    // only kept on plugin dispose, so an app restart still restores closed tabs.
    if (!keepSpool && session.spoolDir) {
      try { rmSync(session.spoolDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }

  // A dead adapter can leave the reader alive with a invalidated handle; the OS
  // port list is the truth, so check it while the page polls state.
  let aliveCheckAt = 0
  const ensureAlive = async () => {
    const open = [...sessions.values()].filter((session) => session.status === 'open')
    if (open.length === 0 || Date.now() - aliveCheckAt < 1200) return
    aliveCheckAt = Date.now()
    let rows
    try { rows = await listPorts({ fresh: true }) } catch { return }
    const present = new Set(rows.map((row) => row.port))
    for (const session of open) {
      if (present.has(session.port)) continue
      session.status = 'error'
      session.error = `port ${session.port} disappeared (device unplugged)`
      try { session.child.kill() } catch { /* already gone */ }
      settleWaiters(session, session.error)
    }
  }

  const open = async (args) => {
    const port = String(args.port ?? '').trim()
    if (!PORT_RE.test(port)) throw new Error(`invalid port "${port}"; expected COM3 or /dev/ttyUSB0`)
    const baud = Number(args.baud ?? 115200)
    if (!Number.isInteger(baud) || baud < 300 || baud > 4000000) throw new Error('baud must be an integer between 300 and 4000000')
    const explicitAlias = args.alias && String(args.alias).trim()
    const samePort = [...sessions.values()].find((item) => item.port === port)
    const alias = explicitAlias || (samePort ? samePort.alias : port)
    const retries = Math.max(0, Math.min(10, Number(args.retries ?? 0) | 0))
    const attempts = retries + 1

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (sessions.has(alias)) {
        const existing = sessions.get(alias)
        if (existing.status === 'closed' || existing.status === 'error') {
          // The reader died (unplugged, board reset, port taken); rebuild it.
          closeSession(existing)
        } else if (existing.port === port) {
          return { alias, port, baud, status: existing.status, reopened: false, attempt }
        } else {
          closeSession(existing)
        }
      }
      const spoolDir = path.join(spoolRoot, sanitize(alias))
      rmSync(spoolDir, { recursive: true, force: true })
      mkdirSync(spoolDir, { recursive: true })
      const session = makeSession(alias, port, baud, spoolDir)
      sessions.set(alias, session)
      const deadline = now() + 6000
      while (session.status === 'starting' && now() < deadline) {
        await new Promise((r) => setTimeout(r, 100))
      }
      if (session.status !== 'error') {
        return { alias, port, baud, status: session.status, reopened: true, attempt }
      }
      const message = session.error || 'failed to open port'
      closeSession(session)
      if (attempt + 1 < attempts) {
        await new Promise((r) => setTimeout(r, 500))
        continue
      }
      throw new Error(retries > 0 ? `${message} (after ${attempts} attempts)` : message)
    }
    throw new Error('failed to open port')
  }

  const disposers = []
  const register = (tool) => disposers.push(ctx.tools.register(tool))

  ctx.effect(() => {
    register({
      name: 'bench_ports',
      description:
        'List serial ports (COMx) with USB vendor/product ids and a short device type. ' +
        'Call this before opening a port when you do not know which COM port the board is on. ' +
        'Returns every port the operating system exposes, including idle ones.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['ports'],
          properties: {
            ports: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['port', 'device', 'manufacturer', 'vid', 'pid', 'type'],
                properties: {
                  port: { type: 'string' }, device: { type: 'string' }, manufacturer: { type: 'string' },
                  vid: { type: 'string' }, pid: { type: 'string' }, type: { type: 'string' },
                  serial: { type: 'string' }, location: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          if (value.ports.length === 0) return [{ type: 'text', text: 'No serial ports detected.' }]
          const lines = value.ports.map((p) => {
            const tags = []
            if (p.serial) tags.push(`sn:${p.serial}`)
            if (p.location) tags.push(`loc:${p.location}`)
            return `${p.port}\t${p.type}\t${p.device}${tags.length ? `\t${tags.join(' ')}` : ''}`
          })
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute() {
        return { ports: await listPorts() }
      },
    })

    register({
      name: 'bench_devices',
      description:
        'Snapshot of the bench: serial ports plus embedded toolchains found on PATH ' +
        '(adb, hdc, openocd, esptool, arduino-cli, arm-none-eabi-gcc, ...). ' +
        'Use this when a board does not respond to decide whether the host side is set up at all.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: 'object', additionalProperties: false,
          required: ['platform', 'ports', 'tools'],
          properties: {
            platform: { type: 'string' },
            ports: { type: 'array', items: { type: 'object', additionalProperties: true } },
            tools: {
              type: 'array',
              items: { type: 'object', additionalProperties: false, required: ['name', 'path'], properties: { name: { type: 'string' }, path: { type: 'string' } } },
            },
          },
        },
        render: (_args, value) => {
          const ports = value.ports.length === 0 ? 'no serial ports' : value.ports.map((p) => `${p.port} (${p.type})`).join(', ')
          const tools = value.tools.length === 0 ? 'none detected' : value.tools.map((t) => t.name).join(', ')
          return [{ type: 'text', text: `platform: ${value.platform}\nserial: ${ports}\ntoolchains: ${tools}` }]
        },
      },
      async execute() {
        const [ports, detected] = await Promise.all([listPorts(), detectTools()])
        const configured = Object.entries(loadBench().settings)
          .filter(([key, value]) => key !== 'version' && value && existsSync(value))
          .map(([key, value]) => ({ name: key, path: value }))
        const tools = [...detected]
        for (const tool of configured) {
          if (!tools.some((item) => item.name === tool.name)) tools.push(tool)
        }
        return { platform: process.platform, ports, tools }
      },
    })

    register({
      name: 'bench_recipes',
      description:
        'Adapter recipes from bench.yml: each rule matches a USB VID/PID (or vids list) and supplies the console baud ' +
        'plus reset and flash commands. Call it after bench_ports/bench_devices to learn how to flash or reset the ' +
        'board at hand. Rules are suggestions only; nothing runs automatically. Without id, only recipes that match a ' +
        'currently attached serial port are returned.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string', description: 'return only this recipe id' } },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['recipes'],
          properties: {
            recipes: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false, required: ['id', 'name', 'baud', 'ports', 'reset', 'flash'],
                properties: {
                  id: { type: 'string' }, name: { type: 'string' }, baud: { type: 'integer' },
                  ports: { type: 'array', items: { type: 'string' } },
                  reset: { type: 'string' }, flash: { type: 'string' }, banner: { type: 'string' },
                },
              },
            },
            warning: { type: 'string' },
          },
        },
        render: (_args, value) => {
          const warn = value.warning ? `\n[bench.yml] ${value.warning}` : ''
          if (value.recipes.length === 0) return [{ type: 'text', text: `no matching recipes (check bench.yml or bench_ports)${warn}` }]
          return [{
            type: 'text',
            text: value.recipes.map((r) => `${r.id} (${r.name}) @ ${r.baud} baud\n  ports: ${r.ports.join(', ') || '-'}\n  reset: ${r.reset || '-'}\n  flash: ${r.flash || '-'}${r.banner ? `\n  banner: ${r.banner}` : ''}`).join('\n') + warn,
          }]
        },
      },
      async execute(args) {
        const recipes = loadBench().devices
        const ports = await listPorts().catch(() => [])
        const result = []
        for (const recipe of recipes) {
          const id = String(recipe.id ?? '')
          if (args.id && args.id !== id) continue
          const matched = ports.filter((port) => recipeMatches(recipe, port)).map((port) => port.port)
          if (!args.id && matched.length === 0) continue
          result.push({
            id,
            name: String(recipe.name ?? id),
            baud: Number(recipe.baud) || 115200,
            ports: matched,
            reset: String(recipe.reset ?? ''),
            flash: String(recipe.flash ?? ''),
            banner: String(recipe.banner ?? ''),
          })
        }
        return { recipes: result, warning: loadBench().warning }
      },
    })

    register({
      name: 'bench_serial_open',
      description:
        'Open a serial port and start buffering lines in the background (default 115200 8N1). ' +
        'Returns immediately once the port is open; use bench_serial_tail to read output. ' +
        'The port stays attached across turns until bench_serial_close.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['port'],
        properties: {
          port: { type: 'string', description: 'COM5 or /dev/ttyUSB0' },
          baud: { type: 'integer', minimum: 300, maximum: 4000000, default: 115200 },
          alias: { type: 'string', description: 'short name for later calls, defaults to the port name' },
          retries: { type: 'integer', minimum: 0, maximum: 10, default: 0, description: 'retry attempts when the port is not ready yet (adapter re-enumerating)' },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'port', 'baud', 'status', 'reopened'],
          properties: { alias: { type: 'string' }, port: { type: 'string' }, baud: { type: 'integer' }, status: { type: 'string' }, reopened: { type: 'boolean' }, attempt: { type: 'integer' } },
        },
        render: (_args, v) => [{ type: 'text', text: `${v.alias}: ${v.port} @ ${v.baud} - ${v.status}` }],
      },
      async execute(args) {
        return open(args)
      },
    })

    register({
      name: 'bench_serial_tail',
      description:
        'Read buffered lines from an open serial session, oldest first. ' +
        'Use filter as a regular expression to keep only matching lines (e.g. "error|fail|WARN"). ' +
        'lines defaults to 40, maximum 500. Reports how many lines were dropped by the filter.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          alias: { type: 'string' },
          lines: { type: 'integer', minimum: 1, maximum: 500, default: 40 },
          filter: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'port', 'status', 'lines', 'total', 'matched', 'notables', 'tee'],
          properties: {
            alias: { type: 'string' }, port: { type: 'string' }, status: { type: 'string' },
            error: { type: 'string' },
            lines: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['t', 'text'], properties: { t: { type: 'integer' }, text: { type: 'string' } } } },
            total: { type: 'integer' }, matched: { type: 'integer' },
            notables: { type: 'integer' }, tee: { type: 'string' },
          },
        },
        render: (_args, v) => {
          const header = `${v.alias} (${v.status}): ${v.matched} line(s) of ${v.total}`
          const note = v.notables > 0 ? `\n! ${v.notables} notable line(s) tee'd to ${v.tee}` : ''
          const dead = v.error && v.status !== 'open' ? `\n! ${v.error} - reopen with bench_serial_open` : ''
          if (v.lines.length === 0) return [{ type: 'text', text: `${header}${note}${dead}` }]
          return [{ type: 'text', text: `${header}${note}${dead}\n${renderLines(v.lines)}` }]
        },
      },
      async execute(args) {
        const session = pick(args.alias)
        const limit = Math.min(Math.max(Number(args.lines ?? 40), 1), 500)
        let rows = session.lines
        if (args.filter) {
          const re = new RegExp(String(args.filter), 'i')
          rows = rows.filter((line) => re.test(line.text))
        }
        return {
          alias: session.alias, port: session.port, status: session.status,
          error: session.error,
          lines: rows.slice(-limit), total: session.total, matched: rows.length,
          notables: session.notables, tee: session.teeFile,
        }
      },
    })

    register({
      name: 'bench_serial_wait',
      description:
        'Block until a line matching a regular expression arrives on an open session, or until timeout. ' +
        'Checks the recent buffer first, so a prompt already printed resolves immediately. Useful for boot ' +
        'banners, login prompts, U-Boot, "probe success". timeoutMs defaults to 15000, maximum 120000. ' +
        'On timeout it returns matched:false with recent context so you can see where the console actually is.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['pattern'],
        properties: {
          alias: { type: 'string' },
          pattern: { type: 'string', description: 'JavaScript regular expression, case-insensitive' },
          timeoutMs: { type: 'integer', minimum: 100, maximum: 120000, default: 15000 },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'port', 'pattern', 'matched', 'elapsedMs', 'line', 'recent'],
          properties: {
            alias: { type: 'string' }, port: { type: 'string' }, pattern: { type: 'string' },
            matched: { type: 'boolean' }, elapsedMs: { type: 'integer' },
            line: { type: 'object', additionalProperties: false, required: ['t', 'text'], properties: { t: { type: 'integer' }, text: { type: 'string' } } },
            recent: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['t', 'text'], properties: { t: { type: 'integer' }, text: { type: 'string' } } } },
          },
        },
        render: (_args, v) => {
          if (v.matched) return [{ type: 'text', text: `${v.alias}: matched ${JSON.stringify(v.pattern)} after ${v.elapsedMs} ms\n${renderLines([v.line])}` }]
          return [{ type: 'text', text: `${v.alias}: timeout after ${v.elapsedMs} ms, ${v.recent.length} recent line(s)\n${renderLines(v.recent.slice(-10))}` }]
        },
      },
      async execute(args) {
        const session = pick(args.alias)
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 15000), 100), 120000)
        const result = await waitFor(session, String(args.pattern), timeoutMs)
        return {
          alias: session.alias, port: session.port, pattern: String(args.pattern),
          matched: result.matched, elapsedMs: result.elapsedMs, line: result.line,
          recent: session.lines.slice(-10),
        }
      },
    })

    register({
      name: 'bench_serial_cmd',
      description:
        'Send one line to an open session and (optionally) wait for the response pattern in the same call. ' +
        'This is the usual REPL/console loop collapsed into one step: write "help\\n", expect "commands:". ' +
        'Returns bytes written and, when expect is given, the matched line or a timeout with recent context.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['command'],
        properties: {
          alias: { type: 'string' },
          command: { type: 'string', description: 'line without the trailing newline' },
          expect: { type: 'string', description: 'JavaScript regular expression to wait for' },
          timeoutMs: { type: 'integer', minimum: 100, maximum: 120000, default: 15000 },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'port', 'bytes', 'matched', 'elapsedMs', 'line'],
          properties: {
            alias: { type: 'string' }, port: { type: 'string' }, bytes: { type: 'integer' },
            matched: { type: 'boolean' }, elapsedMs: { type: 'integer' },
            line: { type: 'object', additionalProperties: false, required: ['t', 'text'], properties: { t: { type: 'integer' }, text: { type: 'string' } } },
          },
        },
        render: (_args, v) => {
          if (!v.matched) return [{ type: 'text', text: `${v.alias}: sent ${v.bytes} byte(s); no match within ${v.elapsedMs} ms` }]
          return [{ type: 'text', text: `${v.alias}: sent ${v.bytes} byte(s); matched after ${v.elapsedMs} ms\n${renderLines([v.line])}` }]
        },
      },
      async execute(args) {
        const session = pick(args.alias)
        const written = queueWrite(session, String(args.command), true)
        if (!args.expect) return { ...written, matched: false, elapsedMs: 0, line: { t: 0, text: '' } }
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 15000), 100), 120000)
        const result = await waitFor(session, String(args.expect), timeoutMs)
        return { ...written, matched: result.matched, elapsedMs: result.elapsedMs, line: result.line }
      },
    })

    register({
      name: 'bench_serial_save',
      description:
        'Write the buffered lines of an open session (all, or the last N) to a UTF-8 log file with ISO timestamps. ' +
        'Default path is %TEMP%\\embedded-bench\\logs\\<alias>-<stamp>.log; pass path to override. ' +
        'Use it to archive a boot log or a crash scene before the 2000-line ring buffer evicts it.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          alias: { type: 'string' },
          path: { type: 'string', description: 'absolute or relative target file; directories are created' },
          lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'only the last N lines' },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'path', 'lines', 'bytes'],
          properties: { alias: { type: 'string' }, path: { type: 'string' }, lines: { type: 'integer' }, bytes: { type: 'integer' } },
        },
        render: (_args, v) => [{ type: 'text', text: `saved ${v.lines} line(s) (${v.bytes} bytes) to ${v.path}` }],
      },
      async execute(args) {
        const session = pick(args.alias)
        const rows = args.lines ? session.lines.slice(-Math.min(Math.max(Number(args.lines), 1), 2000)) : session.lines
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const target = args.path
          ? path.resolve(String(args.path))
          : path.join(tmpdir(), 'embedded-bench', 'logs', `${sanitize(session.alias)}-${stamp}.log`)
        const text = rows.map((line) => `[${new Date(line.t).toISOString()}] ${line.text}`).join('\n') + (rows.length ? '\n' : '')
        mkdirSync(path.dirname(target), { recursive: true })
        writeFileSync(target, text, 'utf8')
        return { alias: session.alias, path: target, lines: rows.length, bytes: Buffer.byteLength(text) }
      },
    })

    register({
      name: 'bench_probe',
      description:
        'Identify an unknown board by talking to it: reuses an open session on that port or opens it temporarily, ' +
        'sends a newline, captures the first lines and matches bench.yml `banner` regexes. ' +
        'Closes sessions it opened unless keep is true.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['port'],
        properties: {
          port: { type: 'string' },
          bauds: { type: 'array', items: { type: 'integer', minimum: 300, maximum: 4000000 }, maxItems: 6 },
          waitMs: { type: 'integer', minimum: 100, maximum: 10000, default: 900 },
          keep: { type: 'boolean', default: false },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['port', 'results', 'matches'],
          properties: {
            port: { type: 'string' },
            results: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['baud', 'lines'], properties: { baud: { type: 'integer' }, lines: { type: 'array', items: { type: 'string' } } } } },
            matches: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['baud', 'id', 'name'], properties: { baud: { type: 'integer' }, id: { type: 'string' }, name: { type: 'string' } } } },
          },
        },
        render: (_args, v) => {
          const body = v.results.map((r) => `@${r.baud}:\n${r.lines.length ? r.lines.map((line) => '  ' + line).join('\n') : '  (silent)'}`).join('\n')
          const hit = v.matches.map((m) => `${m.id} (${m.name}) @${m.baud}`)
          return [{ type: 'text', text: `${v.port}\n${body}${hit.length ? `\nmatch: ${hit.join('; ')}` : ''}` }]
        },
      },
      async execute(args) {
        const port = String(args.port ?? '').trim()
        if (!PORT_RE.test(port)) throw new Error(`invalid port "${port}"; expected COM3 or /dev/ttyUSB0`)
        const bauds = (Array.isArray(args.bauds) && args.bauds.length ? args.bauds : [115200]).map((b) => Number(b))
        const waitMs = Math.min(Math.max(Number(args.waitMs ?? 900), 100), 10000)
        const recipes = loadBench().devices.filter((device) => device.banner)
        const results = []
        const matches = []
        const reused = [...sessions.values()].find((s) => s.port === port && s.status === 'open')
        for (const baud of bauds) {
          let session = reused && reused.baud === baud ? reused : null
          const opened = !session
          if (!session) {
            const alias = `probe-${baud}`
            await open({ port, baud, alias })
            session = sessions.get(alias)
          }
          const from = session.lines.length
          try { queueWrite(session, '') } catch { /* closed between calls */ }
          await waitFor(session, '.', waitMs, from)
          const lines = session.lines.slice(from).slice(-8).map((line) => line.text)
          for (const recipe of recipes) {
            let re
            try { re = new RegExp(String(recipe.banner), 'i') } catch { continue }
            if (lines.some((line) => re.test(line))) {
              matches.push({ baud, id: String(recipe.id), name: String(recipe.name ?? recipe.id) })
            }
          }
          results.push({ baud, lines })
          if (opened && !args.keep) closeSession(session)
        }
        return { port, results, matches }
      },
    })

    register({
      name: 'bench_modbus',
      description:
        'Decode one Modbus RTU frame given as hex (request, response or exception). Verifies the CRC and reports ' +
        'function, address, registers/coils or exception code. Use it on a line captured by bench_serial_tail ' +
        'when the device speaks Modbus instead of text.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['frame'],
        properties: { frame: { type: 'string', description: 'hex bytes, e.g. "01 03 00 00 00 0A C5 CD"' } },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['ok', 'crcOk', 'summary'],
          properties: { ok: { type: 'boolean' }, crcOk: { type: 'boolean' }, summary: { type: 'string' } },
        },
        render: (_args, v) => [{ type: 'text', text: v.summary }],
      },
      async execute(args) {
        return decodeModbus(args.frame)
      },
    })

    register({
      name: 'bench_flash',
      description:
        'Build the flashing command for a firmware file (esptool, st-flash, rkdeveloptool, dfu-util) and list it. ' +
        'Dry-run unless confirm is true: only then it checks the file exists and executes with a timeout. ' +
        'Always print the command first; flashing is irreversible, so confirm explicitly.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['tool'],
        properties: {
          tool: { type: 'string', enum: ['esptool', 'st-flash', 'rkdeveloptool', 'dfu-util'] },
          file: { type: 'string', description: 'firmware image (absolute or workspace-relative)' },
          chip: { type: 'string', enum: ['esp32', 'esp32s3', 'esp32c3', 'esp32c6'], default: 'esp32' },
          port: { type: 'string', description: 'defaults to the open session port' },
          baud: { type: 'integer', minimum: 9600, maximum: 3000000, default: 460800 },
          offset: { type: 'string', default: '0x0' },
          mode: { type: 'string', enum: ['db', 'wl', 'ul'], default: 'wl', description: 'rkdeveloptool sub-command' },
          extraArgs: { type: 'array', items: { type: 'string' }, maxItems: 20 },
          confirm: { type: 'boolean', default: false },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, default: 300000 },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['ok', 'dryRun', 'tool', 'command', 'exitCode', 'output'],
          properties: {
            ok: { type: 'boolean' }, dryRun: { type: 'boolean' }, tool: { type: 'string' },
            command: { type: 'array', items: { type: 'string' } },
            exitCode: { type: 'integer' }, output: { type: 'string' },
          },
        },
        render: (_args, v) => [{
          type: 'text',
          text: (v.dryRun ? '[dry-run] ' : '') + v.command.map((part) => (part.includes(' ') ? JSON.stringify(part) : part)).join(' ') +
            (v.dryRun ? '\nconfirm:true to execute' : `\nexit ${v.exitCode}${v.output ? '\n' + v.output.slice(-1200) : ''}`),
        }],
      },
      async execute(args) {
        const resolved = { ...args }
        if (!resolved.port) {
          const open = [...sessions.values()]
          if (open.length === 1) resolved.port = open[0].port
        }
        const argv = buildFlashCommand(resolved)
        if (!args.confirm) return { ok: true, dryRun: true, tool: args.tool, command: argv, exitCode: -1, output: '' }
        if (!args.file) throw new Error('file is required when confirm is true')
        let target = path.resolve(String(args.file))
        if (!existsSync(target) && !path.isAbsolute(String(args.file))) {
          const alt = path.resolve(process.env.USERPROFILE ?? '', String(args.file))
          if (existsSync(alt)) target = alt
        }
        if (!existsSync(target)) throw new Error(`file not found: ${target} (relative paths resolve against the DSH process cwd; prefer an absolute path)`)
        const { code, out } = await runProcess(argv, Math.min(Math.max(Number(args.timeoutMs ?? 300000), 1000), 600000))
        return { ok: code === 0, dryRun: false, tool: args.tool, command: argv, exitCode: code, output: out.trim().slice(-4000) }
      },
    })

    register({
      name: 'bench_reset',
      description:
        'Run the reset command declared by a bench.yml recipe (e.g. "adb reboot", "esptool ... run", an openocd reset). ' +
        'Dry-run unless confirm is true; only the recipe string from bench.yml is executed, through cmd.exe. ' +
        'Recipes without a reset command fail loudly instead of guessing.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['id'],
        properties: {
          id: { type: 'string', description: 'recipe id from bench_recipes' },
          confirm: { type: 'boolean', default: false },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000, default: 60000 },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['ok', 'dryRun', 'id', 'command', 'exitCode', 'output'],
          properties: {
            ok: { type: 'boolean' }, dryRun: { type: 'boolean' }, id: { type: 'string' },
            command: { type: 'string' }, exitCode: { type: 'integer' }, output: { type: 'string' },
          },
        },
        render: (_args, v) => [{
          type: 'text',
          text: (v.dryRun ? '[dry-run] ' : '') + `${v.id}: ${v.command}` + (v.dryRun ? '\nconfirm:true to execute' : `\nexit ${v.exitCode}${v.output ? '\n' + v.output.slice(-1200) : ''}`),
        }],
      },
      async execute(args) {
        const recipe = loadBench().devices.find((item) => String(item.id ?? '') === String(args.id))
        if (!recipe) throw new Error(`no recipe with id "${args.id}" in bench.yml`)
        const command = String(recipe.reset ?? '').trim()
        if (!command) throw new Error(`recipe "${args.id}" declares no reset command`)
        if (!args.confirm) return { ok: true, dryRun: true, id: String(args.id), command, exitCode: -1, output: '' }
        // recipe commands are written as bare tool names; bench.yml `settings` may pin their absolute paths
        const dirs = Object.values(loadBench().settings).map((value) => path.dirname(String(value))).filter(Boolean)
        const env = dirs.length
          ? { ...process.env, PATH: `${[...new Set(dirs)].join(';')};${process.env.PATH ?? ''}` }
          : process.env
        const { code, out } = await runProcess(['cmd.exe', '/d', '/s', '/c', command], Math.min(Math.max(Number(args.timeoutMs ?? 60000), 1000), 300000), env)
        return { ok: code === 0, dryRun: false, id: String(args.id), command, exitCode: code, output: out.trim().slice(-4000) }
      },
    })

    register({
      name: 'bench_serial_reset',
      description:
        'Pulse a modem control line (RTS or DTR) to reboot the MCU on an open session, then wait for a boot banner ' +
        'that appears AFTER the pulse. No extra handle is opened: the control JSON goes through the same child that ' +
        'owns the port. Which line resets which board is wiring-dependent; pass line/invert for boards that differ. ' +
        'Boards whose reset is not wired to RTS/DTR should use bench_reset (recipe command, e.g. adb reboot).',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          alias: { type: 'string' },
          line: { type: 'string', enum: ['rts', 'dtr'], default: 'rts', description: 'control line to assert' },
          invert: { type: 'boolean', default: false, description: 'assert the line with the opposite level' },
          holdMs: { type: 'integer', minimum: 10, maximum: 5000, default: 120 },
          pattern: { type: 'string', description: 'regex to wait for after the pulse', default: 'rst:|boot:|Booting|second stage|login:' },
          timeoutMs: { type: 'integer', minimum: 500, maximum: 60000, default: 10000 },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'pulsed', 'matched', 'elapsedMs', 'line'],
          properties: {
            alias: { type: 'string' }, pulsed: { type: 'boolean' }, matched: { type: 'boolean' }, elapsedMs: { type: 'integer' },
            line: { type: 'object', additionalProperties: false, required: ['t', 'text'], properties: { t: { type: 'integer' }, text: { type: 'string' } } },
          },
        },
        render: (_args, v) => [{
          type: 'text',
          text: v.matched
            ? `${v.alias}: reset pulsed, "${v.line.text}" after ${v.elapsedMs} ms`
            : `${v.alias}: reset pulsed, no banner within timeout`,
        }],
      },
      async execute(args) {
        const session = pick(args.alias)
        if (session.status !== 'open') throw new Error(`session "${session.alias}" is ${session.status}; cannot reset`)
        const start = session.total
        const level = args.invert ? false : true
        const control = {
          [args.line ?? 'rts']: level,
          holdMs: Math.min(Math.max(Number(args.holdMs ?? 120), 10), 5000),
          releaseDtr: false,
          releaseRts: false,
        }
        writeFileSync(path.join(session.spoolDir, '!reset'), JSON.stringify(control))
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 10000), 500), 60000)
        const waited = await waitFor(session, String(args.pattern ?? 'rst:|boot:|Booting|second stage|login:'), timeoutMs, start)
        return { alias: session.alias, pulsed: true, matched: waited.matched, elapsedMs: waited.elapsedMs, line: waited.line }
      },
    })

    register({
      name: 'bench_serial_script',
      description:
        'Run a short sequence of writes and waits on an open session: each step sends text and optionally waits ' +
        'for a regex before the next step (login prompts, shell commands, U-Boot steps). Stops at the first ' +
        'timeout unless continueOnTimeout is true. dryRun returns the plan without writing to the port.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['steps'],
        properties: {
          alias: { type: 'string' },
          steps: {
            type: 'array', minItems: 1, maxItems: 25,
            items: {
              type: 'object', additionalProperties: false, required: ['text'],
              properties: {
                text: { type: 'string' },
                expect: { type: 'string', description: 'regex to wait for after sending' },
                timeoutMs: { type: 'integer', minimum: 100, maximum: 120000, default: 15000 },
              },
            },
          },
          continueOnTimeout: { type: 'boolean', default: false },
          dryRun: { type: 'boolean', default: false },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'port', 'steps', 'completed', 'dryRun'],
          properties: {
            alias: { type: 'string' }, port: { type: 'string' }, completed: { type: 'boolean' }, dryRun: { type: 'boolean' },
            steps: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false, required: ['index', 'text', 'sent', 'matched', 'elapsedMs', 'line'],
                properties: {
                  index: { type: 'integer' }, text: { type: 'string' }, sent: { type: 'boolean' },
                  matched: { type: 'boolean' }, elapsedMs: { type: 'integer' },
                  line: { type: 'object', additionalProperties: false, required: ['t', 'text'], properties: { t: { type: 'integer' }, text: { type: 'string' } } },
                },
              },
            },
          },
        },
        render: (_args, v) => [{
          type: 'text',
          text: (v.dryRun ? '[dry-run] ' : '') + v.steps.map((step) => {
            const state = !step.sent ? 'planned' : step.matched ? `ok ${step.elapsedMs} ms` : 'timeout'
            return `${step.index}. ${JSON.stringify(step.text)} -> ${state}${step.line.text ? `: ${step.line.text}` : ''}`
          }).join('\n') + `\ncompleted: ${v.completed}`,
        }],
      },
      async execute(args) {
        const session = pick(args.alias)
        const results = []
        let completed = true
        for (const [index, step] of args.steps.entries()) {
          if (args.dryRun) {
            results.push({ index: index + 1, text: String(step.text), sent: false, matched: false, elapsedMs: 0, line: { t: 0, text: '' } })
            continue
          }
          const written = queueWrite(session, String(step.text), true)
          if (!step.expect) {
            results.push({ index: index + 1, text: String(step.text), sent: written.bytes > 0, matched: false, elapsedMs: 0, line: { t: 0, text: '' } })
            continue
          }
          const timeoutMs = Math.min(Math.max(Number(step.timeoutMs ?? 15000), 100), 120000)
          const waited = await waitFor(session, String(step.expect), timeoutMs)
          results.push({ index: index + 1, text: String(step.text), sent: true, matched: waited.matched, elapsedMs: waited.elapsedMs, line: waited.line })
          if (!waited.matched) { completed = false; if (!args.continueOnTimeout) break }
        }
        return { alias: session.alias, port: session.port, steps: results, completed, dryRun: Boolean(args.dryRun) }
      },
    })

    register({
      name: 'bench_serial_send',
      description:
        'Write to an open serial session. Text goes out as UTF-8 and appendNewline defaults to true (what ' +
        'U-Boot, busybox and STM32 shells expect). Pass hex instead of text to send raw bytes (Modbus RTU, ' +
        'binary frames); hex is sent verbatim with no newline. The write is queued through the existing port ' +
        'handle, so a short delay may occur before bytes leave.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          alias: { type: 'string' },
          text: { type: 'string' },
          hex: { type: 'string', description: 'raw bytes as hex, e.g. "01 03 00 00 00 0A C5 CD"' },
          appendNewline: { type: 'boolean', default: true },
        },
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['alias', 'port', 'bytes'],
          properties: { alias: { type: 'string' }, port: { type: 'string' }, bytes: { type: 'integer' } },
        },
        render: (_args, v) => [{ type: 'text', text: `sent ${v.bytes} byte(s) to ${v.alias} (${v.port})` }],
      },
      async execute(args) {
        const session = pick(args.alias)
        if (args.hex !== undefined) {
          const cleaned = String(args.hex).replace(/0x/gi, '').replace(/[\s,;:-]/g, '')
          if (!/^[0-9a-fA-F]+$/.test(cleaned) || cleaned.length % 2 !== 0) throw new Error('hex must be an even number of hex digits')
          return queueBytes(session, Buffer.from(cleaned, 'hex'))
        }
        if (args.text === undefined || String(args.text).length === 0) throw new Error('pass text or hex')
        return queueWrite(session, args.text, args.appendNewline !== false)
      },
    })

    register({
      name: 'bench_serial_close',
      description: 'Detach one serial session (alias) or every session when alias is omitted.',
      parameters: { type: 'object', additionalProperties: false, properties: { alias: { type: 'string' } } },
      output: {
        schema: { type: 'object', additionalProperties: false, required: ['closed'], properties: { closed: { type: 'array', items: { type: 'string' } } } },
        render: (_args, v) => [{ type: 'text', text: v.closed.length === 0 ? 'no sessions were open' : `closed: ${v.closed.join(', ')}` }],
      },
      async execute(args) {
        const closed = []
        if (args.alias) {
          const session = sessions.get(String(args.alias))
          if (!session) throw new Error(`no open serial session named "${args.alias}"`)
          closeSession(session)
          closed.push(session.alias)
        } else {
          for (const session of [...sessions.values()]) {
            closeSession(session)
            closed.push(session.alias)
          }
        }
        return { closed }
      },
    })

    return () => {
      for (const session of [...sessions.values()]) closeSession(session, true)
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* best effort */ }
      }
      // Keep the spool on disk: the next start restores these tabs as closed.
      if (process.env.EMBEDDED_BENCH_PURGE === '1') rmSync(spoolRoot, { recursive: true, force: true })
    }
  })

  // Operator page + JSON API. Optional: the host may run without the web carrier,
  // so wait for the service instead of reading it once at apply time.
  ctx.inject(['webServer'], (webCtx) => {
    const web = webCtx.webServer
    const pagePath = path.join(HERE, 'page.html')
    webCtx.effect(() => {
      const disposersWeb = []
      const json = (value, status = 200) => new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
      const state = async (count) => {
    await ensureAlive()
    return {
        generatedAt: Date.now(),
        ports: await listPorts().catch(() => []),
        sessions: [...sessions.values()].map((session) => ({
          alias: session.alias,
          port: session.port,
          baud: session.baud,
          status: session.status,
          total: session.total,
          error: session.error,
          lines: session.lines.slice(-count),
        })),
      }
      }

      disposersWeb.push(web.register({
        kind: 'prefix', path: '/bench', auth: 'anonymous',
        resource: async (request) => {
          const url = new URL(request.url)
          if (url.pathname !== '/bench/' && url.pathname !== '/bench') return json({ error: 'not found' }, 404)
          return new Response(readFileSync(pagePath), {
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          })
        },
      }))
      disposersWeb.push(web.register({
        kind: 'prefix', path: '/bench/api', auth: 'anonymous',
        handler: async (req, res) => {
          const reply = (status, value) => {
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(value))
          }
          const readBody = () => new Promise((resolve) => {
            let raw = ''
            req.setEncoding('utf8')
            req.on('data', (chunk) => { raw += chunk })
            req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) } })
            req.on('error', () => resolve({}))
          })
          const url = new URL(req.url ?? '/', 'http://localhost')
          try {
            if (req.method === 'POST') {
              // The API is anonymous on loopback, so keep other sites from driving the port through
              // a no-cors POST: JSON bodies require a preflight this route never answers.
              const type = String(req.headers['content-type'] ?? '')
              if (!type.toLowerCase().startsWith('application/json')) {
                return reply(415, { error: 'POST requires content-type application/json' })
              }
              const origin = String(req.headers.origin ?? '')
              if (origin && origin !== 'dsh-app://app' && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
                return reply(403, { error: 'cross-origin request rejected' })
              }
            }
            if (url.pathname === '/bench/api/state') {
              const count = Math.min(Math.max(Number(url.searchParams.get('lines') ?? 200), 1), 500)
              return reply(200, await state(count))
            }
            if (url.pathname === '/bench/api/open') {
              return reply(200, await open(await readBody()))
            }
            if (url.pathname === '/bench/api/send') {
              const payload = await readBody()
              const session = pick(payload.alias)
              if (payload.hex) {
                const cleaned = String(payload.hex).replace(/0x/gi, '').replace(/[\s,;:-]/g, '')
                if (!/^[0-9a-fA-F]+$/.test(cleaned) || cleaned.length % 2 !== 0) return reply(400, { error: 'hex must be an even number of hex digits' })
                return reply(200, queueBytes(session, Buffer.from(cleaned, 'hex')))
              }
              return reply(200, queueWrite(session, payload.text, payload.appendNewline !== false))
            }
            if (url.pathname === '/bench/api/wait') {
              const payload = await readBody()
              const session = pick(payload.alias)
              const timeoutMs = Math.min(Math.max(Number(payload.timeoutMs ?? 15000), 100), 120000)
              return reply(200, await waitFor(session, String(payload.pattern ?? ''), timeoutMs))
            }
            if (url.pathname === '/bench/api/ui') {
              const uiPath = path.join(spoolRoot, 'ui.json')
              const readUi = () => {
                try {
                  const value = JSON.parse(readFileSync(uiPath, 'utf8'))
                  return value && typeof value === 'object' ? value : {}
                } catch { return {} }
              }
              if (req.method === 'POST') {
                const payload = await readBody()
                const next = { ...readUi(), ...payload, savedAt: new Date().toISOString() }
                writeFileSync(uiPath, JSON.stringify(next))
                return reply(200, next)
              }
              return reply(200, readUi())
            }
            if (url.pathname === '/bench/api/browser') {
              if (req.method !== 'POST') return reply(405, { error: 'POST only' })
              const payload = await readBody()
              const raw = String(payload.url ?? '').trim()
              const port = req.socket && req.socket.localPort
              const fallback = port ? new URL(`http://127.0.0.1:${port}/bench/`) : null
              let target = null
              if (raw) {
                try {
                  const candidate = new URL(raw)
                  // The shell page origin is a custom scheme (dsh-app://), so only trust loopback http(s).
                  if (/^https?:$/.test(candidate.protocol) && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(candidate.hostname)) {
                    target = candidate
                  }
                } catch { /* fall through to the socket port */ }
              }
              target = target ?? fallback
              if (!target) return reply(400, { error: 'cannot determine the bench port' })
              // The desktop shell blocks window.open(), so the page is handed to the system browser instead.
              spawn('cmd', ['/c', 'start', '', target.href], { windowsHide: true, detached: true, stdio: 'ignore' }).unref()
              return reply(200, { opened: target.href })
            }
            if (url.pathname === '/bench/api/close') {
              const payload = await readBody()
              const closed = []
              if (payload.alias) {
                const session = sessions.get(String(payload.alias))
                if (!session) return reply(400, { error: `no open serial session named "${payload.alias}"` })
                closeSession(session)
                closed.push(session.alias)
              } else {
                for (const session of [...sessions.values()]) { closeSession(session); closed.push(session.alias) }
              }
              return reply(200, { closed })
            }
            return reply(404, { error: 'not found' })
          } catch (error) {
            return reply(400, { error: String(error instanceof Error ? error.message : error) })
          }
        },
      }))

      return () => {
        for (const dispose of disposersWeb.splice(0)) {
          try { dispose() } catch { /* best effort */ }
        }
      }
    })
  })
}


/** Exported for the unit tests only; the runtime surface is the Cordis plugin above. */
export const internals = {
  parseBenchYml, deviceType, recipeMatches, modbusCrc, decodeModbus, listPorts,
  queueBytes, settleWaiters, waitFor, restoreSessions,
}
