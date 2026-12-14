'use strict'

// A separate Node.js process for each simulated backend startup.
// Its current working directory is supplied by the parent test and points to
// a unique OS temporary directory, so connection.ts opens only disposable data/bitt.db.
const assert = require('node:assert/strict')
const path = require('node:path')
const backendRoot = path.resolve(__dirname, '../..')
const stage = process.argv[2]
const dbModule = require(path.join(backendRoot, 'dist/database/connection.js'))
const repository = require(path.join(backendRoot, 'dist/repositories/torrent.repository.js'))
const engineClient = require(path.join(backendRoot, 'dist/engine/engine.client.js'))
const { recoverTorrents } = require(path.join(backendRoot, 'dist/services/recovery.service.js'))

const paths = {
  active: 'C:/bitt-test/active.torrent',
  paused: 'C:/bitt-test/paused.torrent',
}
const calls = []
const createdIds = new Set()
const oldLog = console.info
const oldWarn = console.warn
const oldError = console.error
// Capture recovery output so STDOUT contains one machine-readable JSON result.
console.info = () => {}
console.warn = () => {}
console.error = () => {}

function seed() {
  const active = repository.create({
    id: '11111111-1111-4111-8111-111111111111',
    engine_id: 71,
    name: 'Active Test ISO',
    torrent_path: paths.active,
    save_path: 'C:/bitt-test/downloads',
    info_hash_v1: 'a'.repeat(40),
    info_hash_v2: null,
  })
  const paused = repository.create({
    id: '22222222-2222-4222-8222-222222222222',
    engine_id: 72,
    name: 'Paused Test ISO',
    torrent_path: paths.paused,
    save_path: 'C:/bitt-test/downloads',
    info_hash_v1: null,
    info_hash_v2: 'b'.repeat(64),
  })
  assert.equal(repository.updateDesiredState(active.id, 'active'), true)
  return { activeId: active.id, pausedId: paused.id }
}

function installFakeEngine(mode) {
  engineClient.sendEngineRequest = async (method, params = {}) => {
    calls.push({ method, params })
    if (method === 'add_torrent') {
      const active = params.torrentPath === paths.active
      const torrentId = active ? 501 : 502
      if (mode === 'add-failure' && active) throw new Error('Simulated add failure')
      if (mode === 'invalid-response' && active) return { success: true, torrentId: 'invalid', added: true, alreadyExists: false }
      if (mode === 'already-exists' && active) return { success: true, torrentId, added: false, alreadyExists: true }
      createdIds.add(torrentId)
      return { success: true, torrentId, added: true, alreadyExists: false }
    }
    if (method === 'resume_torrent') {
      if ((mode === 'resume-failure' || mode === 'already-exists' || mode === 'cleanup-failure') && params.torrentId === 501) {
        throw new Error('Simulated resume failure')
      }
      return { success: true }
    }
    if (method === 'remove_torrent') {
      if (mode === 'cleanup-failure') throw new Error('Simulated cleanup failure')
      createdIds.delete(params.torrentId)
      return { success: true }
    }
    throw new Error(`Unexpected IPC method ${method}`)
  }
}

async function main() {
  if (stage === 'seed') {
    const ids = seed()
    return { ids, rows: repository.findAll() }
  }
  if (!stage.startsWith('recover:')) throw new Error(`Unknown stage: ${stage}`)
  const mode = stage.slice('recover:'.length)
  installFakeEngine(mode)
  await recoverTorrents()
  return { rows: repository.findAll(), calls, createdIds: [...createdIds] }
}

main()
  .then(result => {
    dbModule.closeDatabase()
    process.stdout.write(`${JSON.stringify(result)}\n`)
  })
  .catch(error => {
    console.info = oldLog
    console.warn = oldWarn
    console.error = oldError
    process.stderr.write(`${error.stack || error}\n`)
    process.exitCode = 1
    try { dbModule.closeDatabase() } catch { /* preserve original failure */ }
  })
