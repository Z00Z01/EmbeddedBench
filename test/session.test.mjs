// Session-level guards that do not need a serial port: closed-handle sends and
// pending waits resolved when the reader exits.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { internals } from '../index.js'

const { queueBytes, settleWaiters, waitFor } = internals

test('queueBytes refuses a session whose reader is gone', () => {
  const session = { alias: 'board', port: 'COM9', status: 'closed', error: 'port detached', spoolDir: tmpdir() }
  assert.throws(() => queueBytes(session, Buffer.from([1])), /is closed \(port detached\)[\s\S]*bench_serial_open/)
})

test('queueBytes refuses an empty payload', () => {
  const session = { alias: 'board', port: 'COM9', status: 'open', spoolDir: tmpdir() }
  assert.throws(() => queueBytes(session, Buffer.alloc(0)), /nothing to send/)
})

test('queueBytes writes through an open session', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bench-spool-'))
  const session = { alias: 'board', port: 'COM9', status: 'open', spoolDir: dir }
  const out = queueBytes(session, Buffer.from('AT\r\n', 'ascii'))
  assert.equal(out.bytes, 4)
  assert.equal(out.alias, 'board')
})

test('settleWaiters resolves a pending wait instead of letting it time out', async () => {
  const session = { alias: 'board', lines: [], waiters: new Set(), error: null }
  const started = Date.now()
  const pending = waitFor(session, 'never', 5000)
  await new Promise((resolve) => setTimeout(resolve, 20))
  settleWaiters(session, 'serial process exited (1)')
  const result = await pending
  assert.equal(result.matched, false)
  assert.ok(Date.now() - started < 1000, 'wait must settle immediately')
  assert.equal(session.error, 'serial process exited (1)')
  assert.equal(session.waiters.size, 0)
})
