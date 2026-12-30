'use strict'

// Tests the real Express SSE route and service, with disposable SQLite + mocked IPC.
// Run as a separate node --test file; do not point this at a running BitT backend.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')

const root = path.resolve(__dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bitt-sse-test-'))
const originalCwd = process.cwd()
process.chdir(temp)

const engineClient = require(path.join(root, 'dist/engine/engine.client.js'))
engineClient.isEngineInitialized = () => true
const active = new Map()
const hash = 'b'.repeat(40)
let nextId = 300
let failStatus = false

engineClient.sendEngineRequest = async (method, params = {}) => {
  switch (method) {
    case 'inspect_torrent':
      return {
        success: true,
        metadata: {
          name: 'SSE Test ISO',
          totalSize: '1000',
          files: [{ path: 'payload.bin', size: 1000 }],
          infoHashes: { v1: hash },
        },
      }
    case 'add_torrent': {
      const torrentId = nextId++
      active.set(torrentId, {
        paused: true,
        state: 'checking_files',
        checking: true,
        progress: 0,
        downloadRate: 250,
        uploadRate: 125,
      })
      return { success: true, torrentId, name: 'SSE Test ISO', added: true, alreadyExists: false }
    }
    case 'get_torrent_status': {
      if (failStatus) throw new Error('Simulated statistics outage')
      const torrent = active.get(params.torrentId)
      if (!torrent) throw new Error('Not found')
      return {
        torrentId: params.torrentId, name: 'SSE Test ISO', state: torrent.state,
        paused: torrent.paused, checking: torrent.checking,
        progress: torrent.progress, downloaded: 400, total: 1000,
        downloadRate: torrent.downloadRate, uploadRate: torrent.uploadRate,
        connectedPeers: 2, connectedSeeds: 1, totalWanted: 1000, totalWantedDone: 400,
        uploadMode: torrent.uploadMode ?? false, errorFile: torrent.errorFile ?? -1,
        error: torrent.error ?? null,
      }
    }
    case 'resume_torrent':
    case 'pause_torrent': {
      const torrent = active.get(params.torrentId)
      if (!torrent) throw new Error('Not found')
      torrent.paused = method === 'pause_torrent'
      return { success: true }
    }
    case 'remove_torrent':
      active.delete(params.torrentId)
      return { success: true }
    default:
      throw new Error(`Unexpected IPC request: ${method}`)
  }
}

const app = require(path.join(root, 'dist/app.js')).default
const { closeDatabase } = require(path.join(root, 'dist/database/connection.js'))
const server = app.listen(0, '127.0.0.1')
let baseUrl
const openStreams = new Set()

// Small SSE reader: process chunks incrementally, preserving partial frames.
async function subscribe() {
  const controller = new AbortController()
  const response = await fetch(baseUrl + '/api/torrents/events', {
    signal: controller.signal,
    headers: { accept: 'text/event-stream' },
  })
  assert.equal(response.status, 200)
  assert.ok(response.body)
  const stream = {
    response, controller, closed: false, events: [], waiters: [],
    close() {
      if (this.closed) return
      this.closed = true
      controller.abort()
      openStreams.delete(this)
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('SSE stream closed'))
    },
    waitFor(predicate, timeoutMs = 6000) {
      const existing = this.events.find(predicate)
      if (existing) return Promise.resolve(existing)
      if (this.closed) return Promise.reject(new Error('SSE stream closed'))
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject }
        this.waiters.push(waiter)
        const timer = setTimeout(() => {
          this.waiters = this.waiters.filter(x => x !== waiter)
          reject(new Error('Timed out waiting for matching SSE event'))
        }, timeoutMs)
        waiter.resolve = value => { clearTimeout(timer); resolve(value) }
        waiter.reject = error => { clearTimeout(timer); reject(error) }
      })
    },
  }
  openStreams.add(stream)
  void (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n')
        let boundary
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          if (!frame || frame.startsWith(':')) continue
          const lines = frame.split('\n')
          const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim() || 'message'
          const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim() || ''
          const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
          if (!data) continue
          let parsed
          try { parsed = JSON.parse(data) } catch { parsed = data }
          const record = { event, id, data: parsed }
          stream.events.push(record)
          // Keep bounded history for long-running connections.
          if (stream.events.length > 25) stream.events.shift()
          for (const waiter of [...stream.waiters]) {
            if (waiter.predicate(record)) {
              stream.waiters = stream.waiters.filter(x => x !== waiter)
              waiter.resolve(record)
            }
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error('SSE reader failed:', error)
    } finally {
      stream.close()
    }
  })()
  return stream
}

async function api(method, url, body) {
  const response = await fetch(baseUrl + url, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  return { status: response.status, data: await response.json() }
}

let persistentId

test.before(async () => {
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  baseUrl = `http://127.0.0.1:${address.port}`
})

test('SSE endpoint responds with correct headers and initial empty snapshot', async () => {
  const s = await subscribe()
  try {
    assert.match(s.response.headers.get('content-type'), /text\/event-stream/i)
    assert.match(s.response.headers.get('cache-control'), /no-cache/i)
    const event = await s.waitFor(e => e.event === 'torrents')
    assert.deepEqual(event.data, [])
  } finally { s.close() }
})

test('SSE publishes newly added torrent with persistent UUID and engine statistics', async () => {
  const s = await subscribe()
  try {
    const res = await api('POST', '/api/torrents', { torrentPath: 'C:/fixtures/sse.torrent', savePath: temp })
    assert.equal(res.status, 201)
    persistentId = res.data.data.id
    const event = await s.waitFor(e => e.event === 'torrents' && e.data.some?.(t => t.id === persistentId))
    assert.equal(event.data.length, 1)
    assert.equal(event.data[0].engineStatus.progress, 0)
    assert.equal(event.data[0].engineStatus.checking, true)
    assert.equal(event.data[0].engineStatus.paused, true)
    assert.equal(event.data[0].engineStatus.downloadRate, 0)
    assert.equal(event.data[0].engineStatus.uploadRate, 0)
    assert.ok(Number(event.id) > 0)
  } finally { s.close() }
})

test('SSE exposes checking at zero progress then reports verified progress after checking', async () => {
  const s = await subscribe()
  try {
    const checking = await s.waitFor(e =>
      e.event === 'torrents' &&
      e.data.some?.(item => item.id === persistentId && item.engineStatus?.checking === true),
    )
    const initial = checking.data.find(item => item.id === persistentId).engineStatus
    assert.equal(initial.progress, 0)
    assert.equal(initial.paused, true)

    const torrent = active.get(300)
    torrent.checking = false
    torrent.state = 'finished'
    torrent.progress = 0.65
    const completed = await s.waitFor(e =>
      e.event === 'torrents' &&
      e.data.some?.(item => item.id === persistentId && item.engineStatus?.checking === false),
    )
    const verified = completed.data.find(item => item.id === persistentId).engineStatus
    assert.equal(verified.progress, 0.65)
    assert.equal(verified.paused, true)
  } finally { s.close() }
})

test('two SSE subscribers both receive resume updates', async () => {
  const first = await subscribe()
  const second = await subscribe()
  try {
    const response = await api('POST', `/api/torrents/${persistentId}/resume`)
    assert.equal(response.status, 200)
    const isResumed = e => e.event === 'torrents' && e.data.some?.(t => t.id === persistentId && t.engineStatus?.paused === false)
    const [a, b] = await Promise.all([first.waitFor(isResumed), second.waitFor(isResumed)])
    assert.equal(a.data[0].engineStatus.downloadRate, 250)
    assert.equal(b.data[0].desired_state, 'active')
  } finally { first.close(); second.close() }
})

test('SSE seeding snapshot zeros download rate while preserving upload rate', async () => {
  const s = await subscribe()
  try {
    const torrent = active.get(300)
    torrent.paused = false
    torrent.state = 'seeding'
    torrent.downloadRate = 180
    torrent.uploadRate = 720

    const event = await s.waitFor(e =>
      e.event === 'torrents' &&
      e.data.some?.(item => item.id === persistentId && item.engineStatus?.state === 'seeding'),
    )
    const status = event.data[0].engineStatus
    assert.equal(status.downloadRate, 0)
    assert.equal(status.uploadRate, 720)
    assert.ok(Number(event.id) > 0)
  } finally { s.close() }
})

test('SSE publishes structured storage errors for the affected torrent', async () => {
  const s = await subscribe()
  try {
    const torrent = active.get(300)
    torrent.uploadMode = true
    torrent.error = {
      kind: 'storage', code: 28, category: 'generic',
      message: 'No space left on device', file: 'Q:/Downloads/payload.bin',
      operation: 5, diskFull: true,
    }
    const event = await s.waitFor(e =>
      e.event === 'torrents' &&
      e.data.some?.(item => item.id === persistentId && item.engineStatus?.error?.diskFull),
    )
    const status = event.data.find(item => item.id === persistentId).engineStatus
    assert.equal(status.error.kind, 'storage')
    assert.equal(status.error.message, 'No space left on device')
    assert.equal(status.uploadMode, true)
  } finally { s.close() }
})

test('engine statistics outage keeps torrent record and emits null engineStatus', async () => {
  const s = await subscribe()
  try {
    failStatus = true
    const event = await s.waitFor(e => e.event === 'torrents' && e.data.some?.(t => t.id === persistentId && t.engineStatus === null))
    assert.equal(event.data[0].id, persistentId)
  } finally { failStatus = false; s.close() }
})

test('SSE emits empty library after torrent removal and allows clean disconnect', async () => {
  const s = await subscribe()
  try {
    const result = await api('DELETE', `/api/torrents/${persistentId}`)
    assert.equal(result.status, 200)
    const event = await s.waitFor(e => e.event === 'torrents' && Array.isArray(e.data) && e.data.length === 0)
    assert.deepEqual(event.data, [])
  } finally { s.close() }
  assert.equal(openStreams.size, 0)
})

test.after(async () => {
  for (const stream of [...openStreams]) stream.close()
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  closeDatabase()
  process.chdir(originalCwd)
  fs.rmSync(temp, { recursive: true, force: true })
})
