import { execSync } from 'node:child_process'
import { apply } from './index.js'
const defs = []
const ctx = { tools: { register: (d) => { defs.push(d); return () => {} } }, effect: (cb) => cb(), get: () => undefined }
apply(ctx)
const t = Object.fromEntries(defs.map((d) => [d.name, d]))
const open = t.bench_serial_open
const tail = t.bench_serial_tail
const send = t.bench_serial_send

await open.execute({ port: 'COM8', alias: 'probe-reconnect' })
console.log('opened:', (await tail.execute({ alias: 'probe-reconnect' })).status)

const pids = execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like \'*tail.ps1*COM8*\' } | Select-Object -ExpandProperty ProcessId"', { encoding: 'utf8' })
  .trim().split(/\s+/).filter(Boolean)
console.log('killing readers:', pids)
for (const pid of pids) { try { process.kill(Number(pid)) } catch {} }
await new Promise((r) => setTimeout(r, 1200))

const after = await tail.execute({ alias: 'probe-reconnect' })
console.log('after kill:', after.status, '|', after.error)
try {
  await send.execute({ alias: 'probe-reconnect', text: 'x' })
  console.log('send: UNEXPECTED success')
} catch (error) {
  console.log('send error:', error.message.slice(0, 90))
}
const reopened = await open.execute({ port: 'COM8', alias: 'probe-reconnect' })
console.log('reopened:', reopened.status, 'reopened flag:', reopened.reopened)
await t.bench_serial_close.execute({ alias: 'probe-reconnect' })
console.log('closed ok')
