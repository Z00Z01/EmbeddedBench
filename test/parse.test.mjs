import { test } from 'node:test'
import assert from 'node:assert/strict'
import { internals } from '../index.js'

const { parseBenchYml, deviceType, recipeMatches, modbusCrc, decodeModbus } = internals

test('parseBenchYml reads devices and settings', () => {
  const parsed = parseBenchYml(`
devices:
  - id: rk3588
    vid: 10C4
    pid: EA60
    baud: 1500000
    name: "RK3588 console"
  - id: esp32
    vids: '1A86, 303A'
    serial: 5786
settings:
  adb: C:\\tools\\adb.exe
`)
  assert.equal(parsed.devices.length, 2)
  assert.equal(parsed.devices[0].baud, '1500000')
  assert.equal(parsed.devices[0].name, 'RK3588 console')
  assert.equal(parsed.devices[1].vids, '1A86, 303A')
  assert.equal(parsed.settings.adb, 'C:\\tools\\adb.exe')
})

test('parseBenchYml ignores comments and blank lines', () => {
  const parsed = parseBenchYml('# header\n\n  # indented comment\ndevices:\n  - id: a\n')
  assert.equal(parsed.devices.length, 1)
  assert.equal(parsed.devices[0].id, 'a')
})

test('recipeMatches: vid/pid, vids list and wildcard', () => {
  const port = { port: 'COM7', vid: '10C4', pid: 'EA60', serial: '0a6c', location: 'Port_#0001' }
  assert.ok(recipeMatches({ vid: '10C4', pid: 'EA60' }, port))
  assert.ok(recipeMatches({ vids: '1A86,10C4' }, port))
  assert.ok(!recipeMatches({ vid: '1A86' }, port))
  assert.ok(!recipeMatches({ pid: '55D4' }, port))
  assert.ok(recipeMatches({ vids: '*' }, port))
})

test('recipeMatches: serial and location narrow two identical adapters', () => {
  const a = { port: 'COM7', vid: '1A86', pid: '7523', serial: 'AAAA1111', location: 'Port_#0003.Hub_#0002' }
  const b = { port: 'COM8', vid: '1A86', pid: '7523', serial: 'BBBB2222', location: 'Port_#0004.Hub_#0002' }
  assert.ok(recipeMatches({ serial: 'aaaa' }, a))
  assert.ok(!recipeMatches({ serial: 'aaaa' }, b))
  assert.ok(recipeMatches({ location: 'Hub_#0002' }, a) && recipeMatches({ location: 'Hub_#0002' }, b))
  assert.ok(!recipeMatches({ location: 'Port_#0004' }, a))
})

test('recipeMatches: ports without USB identity only match a wildcard', () => {
  const virtual = { port: 'COM1', vid: '', pid: '' }
  assert.ok(recipeMatches({ vids: '*' }, virtual))
  assert.ok(!recipeMatches({ vid: '10C4' }, virtual))
})

test('modbusCrc matches the reference frames', () => {
  // 01 03 00 00 00 0A -> C5 CD on the wire (low byte first)
  assert.deepEqual(modbusCrc([0x01, 0x03, 0x00, 0x00, 0x00, 0x0A]), [0xC5, 0xCD])
  assert.deepEqual(modbusCrc([0x01, 0x03, 0x00, 0x00, 0x00, 0x01]), [0x84, 0x0A])
})

const frame = (bytes) => [...bytes, ...modbusCrc(bytes)].map((b) => b.toString(16).padStart(2, '0')).join(' ')

test('decodeModbus reports a good read response', () => {
  // slave 1, fc 3, 2 registers: 42 and 300
  const result = decodeModbus(frame([0x01, 0x03, 0x04, 0x00, 0x2A, 0x01, 0x2C]))
  assert.equal(result.crcOk, true)
  assert.match(result.summary, /2 register\(s\) = \[42, 300\]/)
})

test('decodeModbus reports an exception frame', () => {
  const result = decodeModbus(frame([0x01, 0x83, 0x02]))
  assert.equal(result.ok, true)
  assert.match(result.summary, /exception 2/)
})

test('decodeModbus flags a CRC mismatch instead of guessing', () => {
  const bytes = frame([0x01, 0x03, 0x04, 0x00, 0x2A, 0x01, 0x2C]).split(' ')
  bytes[bytes.length - 2] = bytes[bytes.length - 2] === '00' ? '01' : '00'
  const result = decodeModbus(bytes.join(' '))
  assert.equal(result.ok, false)
  assert.equal(result.crcOk, false)
  assert.match(result.summary, /CRC mismatch/i)
})

test('decodeModbus rejects non-hex input', () => {
  const result = decodeModbus('hello world')
  assert.equal(result.ok, false)
  assert.match(result.summary, /hex/i)
})

test('deviceType maps known adapters and falls back', () => {
  assert.match(deviceType('10C4', 'EA60', ''), /CP210x/)
  assert.equal(deviceType('', '', 'COM1'), 'COM1')
  assert.equal(deviceType('', '', ''), 'unknown serial device')
})
