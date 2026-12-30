'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const backendRoot = path.resolve(__dirname, '..')
const workerPath = path.join(__dirname, 'helpers/recovery-worker.cjs')
const Database = require(path.join(backendRoot, 'node_modules/better-sqlite3'))
const ACTIVE_ID = '11111111-1111-4111-8111-111111111111'
const PAUSED_ID = '22222222-2222-4222-8222-222222222222'

function isolatedDatabase(fn) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bitt-recovery-'))
  try {
    return fn(directory)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

function runWorker(directory, stage) {
  const result = spawnSync(process.execPath, [workerPath, stage], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
    env: { ...process.env, NODE_ENV: 'test' },
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `Worker ${stage} failed:\n${result.stderr}\n${result.stdout}`)
  return JSON.parse(result.stdout.trim())
}

function sqliteRows(directory) {
  const dbPath = path.join(directory, 'data', 'bitt.db')
  assert.ok(fs.existsSync(dbPath), 'the disposable SQLite file should exist')
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    return db.prepare('SELECT * FROM torrents ORDER BY id').all()
  } finally {
    db.close()
  }
}

function byId(rows, id) {
  const row = rows.find(item => item.id === id)
  assert.ok(row, `Expected persistent torrent ${id}`)
  return row
}

function seeded(fn) {
  return isolatedDatabase(directory => {
    const seededData = runWorker(directory, 'seed')
    assert.equal(seededData.rows.length, 2)
    return fn(directory, seededData)
  })
}

test('SQLite records and desired states survive a full Node process restart', () => seeded(directory => {
  const rows = sqliteRows(directory)
  assert.equal(rows.length, 2)
  const active = byId(rows, ACTIVE_ID)
  const paused = byId(rows, PAUSED_ID)
  assert.equal(active.engine_id, 71)
  assert.equal(paused.engine_id, 72)
  assert.equal(active.desired_state, 'active')
  assert.equal(paused.desired_state, 'paused')
  assert.equal(active.info_hash_v1, 'a'.repeat(40))
  assert.equal(paused.info_hash_v2, 'b'.repeat(64))
  assert.equal(active.total_size, '9007199254740993')
  assert.equal(paused.total_size, '0')
  assert.ok(active.created_at && active.updated_at)
  assert.equal(active.save_path, 'C:/bitt-test/downloads')
}))

test('recovery changes engine IDs but preserves UUIDs, paths and hashes', () => seeded(directory => {
  const before = sqliteRows(directory)
  const result = runWorker(directory, 'recover:ok')
  const after = sqliteRows(directory)
  assert.equal(result.rows.length, 2)
  assert.equal(after.length, 2)
  assert.equal(byId(after, ACTIVE_ID).engine_id, 501)
  assert.equal(byId(after, PAUSED_ID).engine_id, 502)
  for (const original of before) {
    const recovered = byId(after, original.id)
    for (const key of ['id', 'name', 'torrent_path', 'save_path', 'total_size', 'info_hash_v1', 'info_hash_v2', 'desired_state', 'created_at']) {
      assert.equal(recovered[key], original[key], `${key} should survive recovery`)
    }
  }
}))

test('recovery resumes only active torrents and leaves paused torrents paused', () => seeded(directory => {
  const { calls } = runWorker(directory, 'recover:ok')
  const added = calls.filter(call => call.method === 'add_torrent')
  const resumed = calls.filter(call => call.method === 'resume_torrent')
  assert.equal(added.length, 2)
  assert.ok(added.every(call => call.params.recoveryTorrent === true))
  assert.equal(added.filter(call => call.params.desiredPaused === true).length, 1)
  assert.equal(added.filter(call => call.params.desiredPaused === false).length, 1)
  assert.equal(calls.some(call => call.method === 'remove_torrent'), false)
  assert.deepEqual(resumed, [
    { method: 'resume_torrent', params: { torrentId: 501 } }
  ])
  assert.deepEqual(calls.at(-1), { method: 'complete_recovery', params: {} })
}))

test('zero-torrent recovery is acknowledged exactly once', () => isolatedDatabase(directory => {
  const result = runWorker(directory, 'recover:zero')
  assert.deepEqual(result.completionCalls, [
    { method: 'complete_recovery', params: {} }
  ])
}))

test('stale engine generation is never acknowledged after restoration', () => seeded(directory => {
  const { calls, recoveryError } = runWorker(directory, 'recover:stale-generation')
  assert.match(recoveryError, /Engine changed before recovery acknowledgement/)
  assert.deepEqual(calls.filter(call => call.method === 'complete_recovery'), [])
}))

test('shutdown cancels recovery between IPC operations without acknowledging it', () => seeded(directory => {
  const { calls, completionCalls, recoveryError } = runWorker(directory, 'recover:shutdown-cancel')
  assert.match(recoveryError, /Torrent recovery cancelled/)
  assert.equal(calls.filter(call => call.method === 'add_torrent').length, 1)
  assert.equal(calls.some(call => call.method === 'resume_torrent'), false)
  assert.deepEqual(completionCalls, [])
}))

test('a failed add preserves the record, clears only its mapping and recovers the other torrent', () => seeded(directory => {
  const { calls } = runWorker(directory, 'recover:add-failure')
  const rows = sqliteRows(directory)
  assert.equal(rows.length, 2)
  assert.equal(byId(rows, ACTIVE_ID).engine_id, null)
  assert.equal(byId(rows, ACTIVE_ID).desired_state, 'active')
  assert.equal(byId(rows, PAUSED_ID).engine_id, 502)
  assert.equal(calls.some(call => call.method === 'remove_torrent'), false)
  assert.deepEqual(calls.filter(call => call.method === 'complete_recovery'), [])
}))

test('an invalid engine add response does not delete SQLite data', () => seeded(directory => {
  const { calls } = runWorker(directory, 'recover:invalid-response')
  const rows = sqliteRows(directory)
  assert.equal(rows.length, 2)
  assert.equal(byId(rows, ACTIVE_ID).engine_id, null)
  assert.equal(byId(rows, PAUSED_ID).engine_id, 502)
  assert.equal(calls.some(call => call.method === 'remove_torrent'), false)
}))

test('resume failure compensates a newly added engine handle but keeps its SQLite record', () => seeded(directory => {
  const { calls, createdIds } = runWorker(directory, 'recover:resume-failure')
  const rows = sqliteRows(directory)
  assert.equal(byId(rows, ACTIVE_ID).engine_id, null)
  assert.equal(byId(rows, ACTIVE_ID).desired_state, 'active')
  assert.equal(byId(rows, PAUSED_ID).engine_id, 502)
  assert.ok(calls.some(call => call.method === 'remove_torrent' && call.params.torrentId === 501))
  assert.equal(createdIds.includes(501), false)
  assert.equal(createdIds.includes(502), true)
}))

test('a reused engine handle is never removed when resuming it fails', () => seeded(directory => {
  const { calls } = runWorker(directory, 'recover:already-exists')
  const rows = sqliteRows(directory)
  assert.equal(byId(rows, ACTIVE_ID).engine_id, null)
  assert.equal(byId(rows, PAUSED_ID).engine_id, 502)
  assert.equal(calls.some(call => call.method === 'remove_torrent'), false)
}))

test('cleanup failure still preserves permanent records and clears the failed mapping', () => seeded(directory => {
  const { calls } = runWorker(directory, 'recover:cleanup-failure')
  const rows = sqliteRows(directory)
  assert.equal(rows.length, 2)
  assert.equal(byId(rows, ACTIVE_ID).engine_id, null)
  assert.equal(byId(rows, PAUSED_ID).engine_id, 502)
  assert.ok(calls.some(call => call.method === 'remove_torrent' && call.params.torrentId === 501))
}))

test('repeat recovery never duplicates database records or changes UUIDs', () => seeded(directory => {
  runWorker(directory, 'recover:ok')
  const once = sqliteRows(directory)
  runWorker(directory, 'recover:ok')
  const twice = sqliteRows(directory)
  assert.equal(twice.length, 2)
  assert.deepEqual(twice.map(row => row.id), once.map(row => row.id))
  assert.equal(byId(twice, ACTIVE_ID).engine_id, 501)
  assert.equal(byId(twice, PAUSED_ID).engine_id, 502)
}))
