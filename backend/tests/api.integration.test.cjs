'use strict'

// Run against the compiled Express app, never the production server process.
// Every test run gets its own disposable SQLite database under the OS temp folder.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const backendRoot = path.resolve(__dirname, '..')
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bitt-api-integration-'))
const oldCwd = process.cwd()
process.chdir(testRoot)

// The imported engine module is *not* initialized. Intercept all IPC calls
// before loading app.ts, avoiding real sockets/processes and downloaded files.
const engineClient = require(path.join(backendRoot, 'dist/engine/engine.client.js'))
const calls = []
engineClient.markEngineInitialized = () => {}
let engineInitialized = true
engineClient.isEngineInitialized = () => engineInitialized
engineClient.isEngineAvailable = () => true
let nextEngineId = 100
let failStatus = false
let delayPauseAcknowledgement = false
let inspectionTotalSize = '9007199254740993'
let statusTotal = 1024
const engineTorrents = new Map()
let inspectionInfoHash = 'a'.repeat(40)
let inspectionFiles = [
  { path: 'payload.bin', size: 7340032 },
  { path: 'padding.pad', size: 1 },
  { path: 'empty.txt', size: 0 },
]

engineClient.sendEngineRequest = async (method, params = {}) => {
  calls.push({ method, params })
  switch (method) {
    case 'inspect_torrent':
      return {
        success: true,
        metadata: {
          name: 'Test ISO',
          totalSize: inspectionTotalSize,
          fileCount: 3,
          files: inspectionFiles,
          infoHashes: { v1: inspectionInfoHash },
        },
      }
    case 'add_torrent': {
      const torrentId = nextEngineId++
      engineTorrents.set(torrentId, {
        paused: true,
        pauseRequested: false,
        state: 'checking_files',
        checking: true,
        progress: 0,
        downloadRate: 100,
        uploadRate: 50,
      })
      return { success: true, torrentId, name: 'Test ISO', added: true, alreadyExists: false }
    }
    case 'get_torrent_status': {
      if (failStatus) {
        throw new Error(
          typeof failStatus === 'string' ? failStatus : 'Simulated engine failure',
        )
      }
      const status = engineTorrents.get(params.torrentId)
      if (!status) throw new Error('Unknown engine ID')
      return {
        torrentId: params.torrentId, name: 'Test ISO', state: status.state,
        paused: status.paused, checking: status.checking,
        progress: status.progress, downloaded: 256, total: statusTotal,
        downloadRate: status.downloadRate, uploadRate: status.uploadRate,
        connectedPeers: 2, connectedSeeds: 1, totalWanted: 1024, totalWantedDone: 256,
        uploadMode: status.uploadMode ?? false, errorFile: status.errorFile ?? -1,
        error: status.error ?? null,
      }
    }
    case 'pause_torrent':
    case 'resume_torrent': {
      const torrent = engineTorrents.get(params.torrentId)
      if (!torrent) throw new Error('Unknown engine ID')
      if (method === 'pause_torrent' && delayPauseAcknowledgement) {
        torrent.pauseRequested = true
      } else {
        torrent.paused = method === 'pause_torrent'
      }
      return { success: true }
    }
    case 'remove_torrent':
      engineTorrents.delete(params.torrentId)
      return { success: true }
    default:
      throw new Error(`Unexpected IPC method: ${method}`)
  }
}

const app = require(path.join(backendRoot, 'dist/app.js')).default
const { db, closeDatabase } = require(path.join(backendRoot, 'dist/database/connection.js'))
const torrentRepository = require(path.join(backendRoot, 'dist/repositories/torrent.repository.js'))
const server = app.listen(0, '127.0.0.1')
let baseUrl

test.before(async () => {
  if (!server.listening) {
    const { once } = require('node:events')
    await once(server, 'listening')
  }

  const address = server.address()

  if (!address || typeof address === 'string') {
    throw new Error('Failed to obtain the test server port')
  }

  baseUrl = `http://127.0.0.1:${address.port}`
})

async function request(method, route, body) {
  const response = await fetch(baseUrl + route, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  return { status: response.status, data }
}

// Serial tests deliberately exercise the lifecycle of the *same* torrent.
let torrentId
let engineId

test('health endpoint reports UP', async () => {
  const response = await request('GET', '/health')
  assert.equal(response.status, 200)
  assert.equal(response.data.status, 'UP')
})

test('GET /api/torrents returns an empty library', async () => {
  const response = await request('GET', '/api/torrents')
  assert.equal(response.status, 200)
  assert.equal(response.data.success, true)
  assert.equal(response.data.count, 0)
  assert.deepEqual(response.data.data, [])
})

test('POST rejects missing and blank paths before IPC', async () => {
  const originalCalls = calls.length
  for (const body of [{}, { torrentPath: '  ', savePath: 'C:/downloads' }, { torrentPath: 'C:/test.torrent', savePath: '' }]) {
    const response = await request('POST', '/api/torrents', body)
    assert.equal(response.status, 400)
  }
  assert.equal(calls.length, originalCalls, 'validation must not contact the engine')
})

test('POST creates a torrent and persists a UUID', async () => {
  const response = await request('POST', '/api/torrents', {
    torrentPath: 'C:/fixtures/test.torrent', savePath: testRoot,
  })
  assert.equal(response.status, 201)
  assert.equal(response.data.success, true)
  assert.match(response.data.data.id, /^[0-9a-f-]{36}$/i)
  assert.equal(response.data.data.name, 'Test ISO')
  assert.equal(response.data.data.desired_state, 'paused')
  assert.equal(response.data.data.total_size, '9007199254740993')
  torrentId = response.data.data.id
  engineId = response.data.data.engine_id
  assert.equal(engineTorrents.has(engineId), true)
})

test('POST rejects duplicate info hashes with HTTP 409', async () => {
  const response = await request('POST', '/api/torrents', {
    torrentPath: 'C:/fixtures/test-again.torrent', savePath: testRoot,
  })
  assert.equal(response.status, 409)
  assert.equal(calls.filter(call => call.method === 'add_torrent').length, 1)
})

test('GET list includes engine statistics without changing UUID', async () => {
  const response = await request('GET', '/api/torrents')
  assert.equal(response.status, 200)
  assert.equal(response.data.count, 1)
  assert.equal(response.data.data[0].id, torrentId)
  assert.equal(response.data.data[0].engineStatus.torrentId, engineId)
  assert.equal(response.data.data[0].engineStatus.checking, true)
  assert.equal(response.data.data[0].engineStatus.progress, 0)
  assert.equal(response.data.data[0].total_size, '9007199254740993')
  assert.equal(typeof response.data.version, 'number')
})

test('GET list preserves structured disk-full errors from the engine', async () => {
  const status = engineTorrents.get(engineId)
  status.uploadMode = true
  status.error = {
    kind: 'storage', code: 28, category: 'generic',
    message: 'No space left on device', file: 'Q:/Downloads/payload.bin',
    operation: 5, diskFull: true,
  }
  const response = await request('GET', '/api/torrents')
  const engineStatus = response.data.data[0].engineStatus
  assert.equal(engineStatus.uploadMode, true)
  assert.equal(engineStatus.error.diskFull, true)
  assert.equal(engineStatus.error.message, 'No space left on device')
  assert.equal(engineStatus.error.file, 'Q:/Downloads/payload.bin')
  status.error = null
  status.uploadMode = false
})

test('checking transition reports no download progress until file checking completes', async () => {
  const status = engineTorrents.get(engineId)
  assert.equal(status.paused, true)
  assert.equal(status.checking, true)

  const checking = await request('GET', `/api/torrents/${torrentId}`)
  assert.equal(checking.data.data.engineStatus.checking, true)
  assert.equal(checking.data.data.engineStatus.progress, 0)
  assert.equal(checking.data.data.engineStatus.paused, true)

  status.checking = false
  status.state = 'finished'
  status.progress = 0.75
  const checked = await request('GET', `/api/torrents/${torrentId}`)
  assert.equal(checked.data.data.engineStatus.checking, false)
  assert.equal(checked.data.data.engineStatus.progress, 0.75)
  assert.equal(checked.data.data.engineStatus.paused, true)
})

test('invalid inspected sizes are rejected before adding to the engine', async () => {
  const originalTotalSize = inspectionTotalSize
  const originalAddCalls = calls.filter(call => call.method === 'add_torrent').length
  inspectionTotalSize = '-1'

  try {
    const response = await request('POST', '/api/torrents', {
      torrentPath: 'C:/fixtures/invalid-size.torrent', savePath: testRoot,
    })
    assert.equal(response.status, 500)
    assert.equal(calls.filter(call => call.method === 'add_torrent').length, originalAddCalls)
  } finally {
    inspectionTotalSize = originalTotalSize
  }
})

test('metadata size remains authoritative when engine status total is zero', async () => {
  statusTotal = 0
  try {
    const response = await request('GET', '/api/torrents')
    assert.equal(response.data.data[0].engineStatus.total, 0)
    assert.equal(response.data.data[0].total_size, '9007199254740993')
  } finally {
    statusTotal = 1024
  }
})

test('legacy null size is backfilled from inspection metadata and persisted', async () => {
  db.prepare('UPDATE torrents SET total_size = NULL WHERE id = ?').run(torrentId)

  const firstResponse = await request('GET', '/api/torrents')
  assert.equal(firstResponse.data.data[0].total_size, '9007199254740993')
  assert.equal(
    db.prepare('SELECT total_size FROM torrents WHERE id = ?').get(torrentId).total_size,
    '9007199254740993',
  )

  const inspectionCallsAfterBackfill = calls.filter(call => call.method === 'inspect_torrent').length
  const secondResponse = await request('GET', '/api/torrents')
  assert.equal(secondResponse.data.data[0].total_size, '9007199254740993')
  assert.equal(calls.filter(call => call.method === 'inspect_torrent').length, inspectionCallsAfterBackfill)
})

test('seeding normalizes download rate but preserves upload rate in the list API', async () => {
  const status = engineTorrents.get(engineId)
  status.paused = false
  status.state = 'seeding'
  status.downloadRate = 384
  status.uploadRate = 768

  const response = await request('GET', '/api/torrents')
  const engineStatus = response.data.data[0].engineStatus
  assert.equal(engineStatus.state, 'seeding')
  assert.equal(engineStatus.downloadRate, 0)
  assert.equal(engineStatus.uploadRate, 768)

  const details = await request('GET', `/api/torrents/${torrentId}`)
  assert.equal(details.data.data.engineStatus.downloadRate, 0)
  assert.equal(details.data.data.engineStatus.uploadRate, 768)
})

test('download-to-seeding transition applies the seeding rate policy', async () => {
  const status = engineTorrents.get(engineId)
  status.state = 'downloading'
  status.downloadRate = 512
  status.uploadRate = 128
  let response = await request('GET', '/api/torrents')
  assert.equal(response.data.data[0].engineStatus.downloadRate, 512)
  assert.equal(response.data.data[0].engineStatus.uploadRate, 128)

  status.state = 'seeding'
  status.downloadRate = 96
  status.uploadRate = 640
  response = await request('GET', '/api/torrents')
  assert.equal(response.data.data[0].engineStatus.downloadRate, 0)
  assert.equal(response.data.data[0].engineStatus.uploadRate, 640)
})

test('GET /:id returns torrent details', async () => {
  const response = await request('GET', `/api/torrents/${torrentId}`)
  assert.equal(response.status, 200)
  assert.equal(response.data.data.id, torrentId)
  assert.equal(response.data.data.engineStatus.torrentId, engineId)
})

test('resume then pause update database desired state and engine state', async () => {
  const resume = await request('POST', `/api/torrents/${torrentId}/resume`)
  assert.equal(resume.status, 200)
  assert.equal(resume.data.data.desired_state, 'active')
  let listing = await request('GET', '/api/torrents')
  assert.equal(listing.data.data[0].engineStatus.paused, false)

  const pause = await request('POST', `/api/torrents/${torrentId}/pause`)
  assert.equal(pause.status, 200)
  assert.equal(pause.data.data.desired_state, 'paused')
  listing = await request('GET', '/api/torrents')
  assert.equal(listing.data.data[0].engineStatus.paused, true)
})

test('pause command acceptance does not zero rates before engine pause acknowledgement', async () => {
  const status = engineTorrents.get(engineId)
  status.paused = false
  status.state = 'downloading'
  status.downloadRate = 240
  status.uploadRate = 120
  delayPauseAcknowledgement = true

  try {
    const pause = await request('POST', `/api/torrents/${torrentId}/pause`)
    assert.equal(pause.status, 200)
    assert.equal(pause.data.data.desired_state, 'paused')
    assert.equal(status.pauseRequested, true)

    const transitioning = await request('GET', '/api/torrents')
    assert.equal(transitioning.data.data[0].desired_state, 'paused')
    assert.equal(transitioning.data.data[0].engineStatus.paused, false)
    assert.equal(transitioning.data.data[0].engineStatus.downloadRate, 240)
    assert.equal(transitioning.data.data[0].engineStatus.uploadRate, 120)

    status.paused = true
    status.state = 'downloading'
    status.downloadRate = 240
    status.uploadRate = 120

    const acknowledged = await request('GET', '/api/torrents')
    assert.equal(acknowledged.data.data[0].engineStatus.paused, true)
    assert.equal(acknowledged.data.data[0].engineStatus.downloadRate, 0)
    assert.equal(acknowledged.data.data[0].engineStatus.uploadRate, 0)
  } finally {
    delayPauseAcknowledgement = false
  }
})

test('GET list preserves persistent record if engine statistics fail', async () => {
  failStatus = true
  try {
    const response = await request('GET', '/api/torrents')
    assert.equal(response.status, 200)
    assert.equal(response.data.count, 1)
    assert.equal(response.data.data[0].id, torrentId)
    assert.equal(response.data.data[0].total_size, '9007199254740993')
    assert.equal(response.data.data[0].engineStatus, null)
  } finally {
    failStatus = false
  }
})

test('statistics return null without repeated logs during expected engine unavailability', async () => {
  const originalError = console.error
  const originalFindAll = torrentRepository.findAll
  const records = originalFindAll()
  assert.equal(records.length, 1)
  torrentRepository.findAll = () => [
    ...records,
    { ...records[0], id: `${records[0].id}-second-torrent` },
  ]
  const errors = []
  console.error = (...args) => errors.push(args)
  engineInitialized = false

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await request('GET', '/api/torrents')
      assert.equal(response.status, 200)
      assert.equal(response.data.data.length, 2)
      assert.ok(response.data.data.every(torrent => torrent.engineStatus === null))
    }

    assert.equal(errors.length, 0)
  } finally {
    engineInitialized = true
    console.error = originalError
    torrentRepository.findAll = originalFindAll
  }
})

test('engine disconnect between readiness check and status request stays unavailable without stack logging', async () => {
  const originalError = console.error
  const errors = []
  console.error = (...args) => errors.push(args)
  failStatus = 'Server ended the connection'

  try {
    const response = await request('GET', '/api/torrents')
    assert.equal(response.status, 200)
    assert.equal(response.data.data[0].engineStatus, null)
    assert.equal(errors.length, 0)
  } finally {
    failStatus = false
    console.error = originalError
  }
})

test('unexpected statistics errors remain observable', async () => {
  const originalError = console.error
  const errors = []
  console.error = (...args) => errors.push(args)
  failStatus = 'Unexpected statistics failure'

  try {
    const response = await request('GET', '/api/torrents')
    assert.equal(response.status, 200)
    assert.equal(response.data.data[0].engineStatus, null)
    assert.equal(errors.length, 1)
    assert.match(errors[0][0], /Failed to retrieve statistics for torrent/)
    assert.equal(errors[0][1].message, 'Unexpected statistics failure')
  } finally {
    failStatus = false
    console.error = originalError
  }
})

test('missing torrent returns HTTP 404', async () => {
  const response = await request('GET', `/api/torrents/${randomUUID()}`)
  assert.equal(response.status, 404)
})

test('DELETE without an option removes the record but preserves downloaded files', async () => {
  const savedTorrent = db.prepare('SELECT * FROM torrents WHERE id = ?').get(torrentId)
  const payloadPath = path.join(savedTorrent.save_path, 'payload.bin')
  fs.writeFileSync(payloadPath, 'downloaded bytes')

  const response = await request('DELETE', `/api/torrents/${torrentId}`)
  assert.equal(response.status, 200)
  assert.equal(fs.readFileSync(payloadPath, 'utf8'), 'downloaded bytes')
  assert.equal(engineTorrents.has(engineId), false)
  const listing = await request('GET', '/api/torrents')
  assert.equal(listing.data.count, 0)
})

test('DELETE rejects a non-boolean deletion option without changing engine or database', async () => {
  inspectionInfoHash = 'b'.repeat(40)
  const added = await request('POST', '/api/torrents', {
    torrentPath: 'C:/fixtures/legacy-check.torrent', savePath: testRoot,
  })
  const id = added.data.data.id
  const engineIdForTorrent = added.data.data.engine_id

  const invalid = await request('DELETE', `/api/torrents/${id}`, { deleteDownloadedFiles: 'yes' })
  assert.equal(invalid.status, 400)
  assert.equal(engineTorrents.has(engineIdForTorrent), true)
  assert.ok(db.prepare('SELECT id FROM torrents WHERE id = ?').get(id))
})

test('legacy records without verified storage ownership refuse destructive deletion', async () => {
  db.prepare(`
    INSERT INTO torrents (
      id, engine_id, name, torrent_path, save_path, total_size,
      owned_files_manifest, storage_owner_token, desired_state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, 'paused', ?, ?)
  `).run('legacy-unowned', 999, 'Legacy', 'legacy.torrent', testRoot,
    new Date().toISOString(), new Date().toISOString())
  const removeCallsBefore = calls.filter(call => call.method === 'remove_torrent').length

  const response = await request('DELETE', '/api/torrents/legacy-unowned', { deleteDownloadedFiles: true })
  assert.equal(response.status, 409)
  assert.match(response.data.message, /ownership cannot be proven/)
  assert.ok(db.prepare('SELECT id FROM torrents WHERE id = ?').get('legacy-unowned'))
  assert.equal(calls.filter(call => call.method === 'remove_torrent').length, removeCallsBefore)
})

test('DELETE with explicit permission removes only listed owned files', async () => {
  inspectionInfoHash = 'c'.repeat(40)
  inspectionFiles = [
    { path: 'payload.bin', size: 10 },
    { path: 'nested/disc-two.bin', size: 14 },
  ]
  const added = await request('POST', '/api/torrents', {
    torrentPath: 'C:/fixtures/owned.torrent', savePath: testRoot,
  })
  const id = added.data.data.id
  const engineIdForTorrent = added.data.data.engine_id
  const savePath = added.data.data.save_path
  fs.mkdirSync(path.join(savePath, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(savePath, 'payload.bin'), 'torrent data')
  fs.writeFileSync(path.join(savePath, 'nested', 'disc-two.bin'), 'multi-file data')
  fs.writeFileSync(path.join(savePath, 'user-note.txt'), 'unrelated')

  const response = await request('DELETE', `/api/torrents/${id}`, { deleteDownloadedFiles: true })
  assert.equal(response.status, 200)
  assert.equal(fs.existsSync(path.join(savePath, 'payload.bin')), false)
  assert.equal(fs.existsSync(path.join(savePath, 'nested', 'disc-two.bin')), false)
  assert.equal(fs.readFileSync(path.join(savePath, 'user-note.txt'), 'utf8'), 'unrelated')
  assert.equal(engineTorrents.has(engineIdForTorrent), false)
  assert.equal(db.prepare('SELECT id FROM torrents WHERE id = ?').get(id), undefined)
  inspectionFiles = [
    { path: 'payload.bin', size: 7340032 },
    { path: 'padding.pad', size: 1 },
    { path: 'empty.txt', size: 0 },
  ]
})

test('destructive deletion failure retains the record and restores an engine handle', async t => {
  inspectionInfoHash = 'd'.repeat(40)
  const added = await request('POST', '/api/torrents', {
    torrentPath: 'C:/fixtures/delete-failure.torrent', savePath: testRoot,
  })
  const id = added.data.data.id
  const oldEngineId = added.data.data.engine_id
  const savePath = added.data.data.save_path
  const outside = path.join(testRoot, 'outside-delete-target')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'secret.bin'), 'keep')

  try {
    fs.symlinkSync(outside, path.join(savePath, 'redirect'), 'junction')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip(`Junction creation unavailable: ${error.code}`)
      return
    }
    throw error
  }
  db.prepare('UPDATE torrents SET owned_files_manifest = ? WHERE id = ?')
    .run(JSON.stringify(['redirect/secret.bin']), id)

  const failed = await request('DELETE', `/api/torrents/${id}`, { deleteDownloadedFiles: true })
  assert.equal(failed.status, 500)
  assert.match(failed.data.message, /link/)
  const retained = db.prepare('SELECT * FROM torrents WHERE id = ?').get(id)
  assert.ok(retained)
  assert.notEqual(retained.engine_id, oldEngineId)
  assert.equal(engineTorrents.has(oldEngineId), false)
  assert.equal(engineTorrents.has(retained.engine_id), true)
  assert.equal(fs.readFileSync(path.join(outside, 'secret.bin'), 'utf8'), 'keep')
})

test.after(async () => {
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  closeDatabase()
  process.chdir(oldCwd)
  fs.rmSync(testRoot, { recursive: true, force: true })
})
