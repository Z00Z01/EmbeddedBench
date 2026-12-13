import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { internals } from '../index.js'

test('restoreSessions rebuilds closed tabs from spool state', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'bench-restore-'))
  const dir = path.join(root, 'COM7')
  mkdirSync(dir)
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    alias: 'rk3588',
    port: 'COM7',
    baud: 115200,
    total: 3,
    lines: [{ t: 1, text: 'a' }, { t: 2, text: 'b' }, { t: 3, text: '3' }],
  }))

  const sessions = internals.restoreSessions(root)
  assert.equal(sessions.length, 1)
  const [session] = sessions
  assert.equal(session.alias, 'rk3588')
  assert.equal(session.port, 'COM7')
  assert.equal(session.status, 'closed')
  assert.deepEqual(session.lines.map((line) => line.text), ['a', 'b', '3'])
  assert.match(session.error, /上次运行/)
})

test('restoreSessions ignores directories without usable state', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'bench-restore-empty-'))
  mkdirSync(path.join(root, 'x'))
  assert.deepEqual(internals.restoreSessions(root), [])
  assert.deepEqual(internals.restoreSessions(path.join(root, 'missing')), [])
})
