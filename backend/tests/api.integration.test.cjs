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
let nextEngineId = 100
let failStatus = false
const engineTorrents = new Map()
const infoHash = 'a'.repeat(40)

engineClient.sendEngineRequest = async (method, params = {}) => {
  calls.push({ method, params })
  switch (method) {
    case 'inspect_torrent':
      return { success: true, metadata: { name: 'Test ISO', infoHashes: { v1: infoHash } } }
    case 'add_torrent': {
      const torrentId = nextEngineId++
      engineTorrents.set(torrentId, { paused: true })
      return { success: true, torrentId, name: 'Test ISO', added: true, alreadyExists: false }
    }
    case 'get_torrent_status': {
      if (failStatus) throw new Error('Simulated engine failure')
      const status = engineTorrents.get(params.torrentId)
      if (!status) throw new Error('Unknown engine ID')
      return {
        torrentId: params.torrentId, name: 'Test ISO', state: status.paused ? 'checking_files' : 'downloading',
        paused: status.paused, progress: 0.25, downloaded: 256, total: 1024,
        downloadRate: status.paused ? 0 : 100, uploadRate: 0,
        connectedPeers: 2, connectedSeeds: 1, totalWanted: 1024, totalWantedDone: 256,
      }
    }
    case 'pause_torrent':
    case 'resume_torrent': {
      const torrent = engineTorrents.get(params.torrentId)
      if (!torrent) throw new Error('Unknown engine ID')
      torrent.paused = method === 'pause_torrent'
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
const { closeDatabase } = require(path.join(backendRoot, 'dist/database/connection.js'))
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
    torrentPath: 'C:/fixtures/test.torrent', savePath: 'C:/fixtures/downloads',
  })
  assert.equal(response.status, 201)
  assert.equal(response.data.success, true)
  assert.match(response.data.data.id, /^[0-9a-f-]{36}$/i)
  assert.equal(response.data.data.name, 'Test ISO')
  assert.equal(response.data.data.desired_state, 'paused')
  torrentId = response.data.data.id
  engineId = response.data.data.engine_id
  assert.equal(engineTorrents.has(engineId), true)
})

test('POST rejects duplicate info hashes with HTTP 409', async () => {
  const response = await request('POST', '/api/torrents', {
    torrentPath: 'C:/fixtures/test-again.torrent', savePath: 'C:/fixtures/downloads',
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
  assert.equal(response.data.data[0].engineStatus.progress, 0.25)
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

test('GET list preserves persistent record if engine statistics fail', async () => {
  failStatus = true
  try {
    const response = await request('GET', '/api/torrents')
    assert.equal(response.status, 200)
    assert.equal(response.data.count, 1)
    assert.equal(response.data.data[0].id, torrentId)
    assert.equal(response.data.data[0].engineStatus, null)
  } finally {
    failStatus = false
  }
})

test('missing torrent returns HTTP 404', async () => {
  const response = await request('GET', `/api/torrents/${randomUUID()}`)
  assert.equal(response.status, 404)
})

test('DELETE removes the torrent record and engine handle', async () => {
  const response = await request('DELETE', `/api/torrents/${torrentId}`)
  assert.equal(response.status, 200)
  assert.equal(engineTorrents.has(engineId), false)
  const listing = await request('GET', '/api/torrents')
  assert.equal(listing.data.count, 0)
})

test.after(async () => {
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  closeDatabase()
  process.chdir(oldCwd)
  fs.rmSync(testRoot, { recursive: true, force: true })
})
