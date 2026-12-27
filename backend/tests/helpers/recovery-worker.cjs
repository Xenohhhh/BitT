
'use strict'

// A separate Node.js process for each simulated backend startup.
// Its current working directory points to a unique temporary directory.
const assert = require('node:assert/strict')
const path = require('node:path')

const backendRoot = path.resolve(__dirname, '../..')
const stage = process.argv[2]

const dbModule = require(path.join(backendRoot, 'dist/database/connection.js'))
const repository = require(path.join(backendRoot, 'dist/repositories/torrent.repository.js'))
const engineClient = require(path.join(backendRoot, 'dist/engine/engine.client.js'))
const { recoverTorrentsAndAcknowledge } = require(path.join(backendRoot, 'dist/services/recovery.service.js'))

const paths = {
  active: 'C:/bitt-test/active.torrent',
  paused: 'C:/bitt-test/paused.torrent',
}

const calls = []
const createdIds = new Set()
let continueRecovery = true
let currentGeneration = true
let generationCheckCount = 0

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
    total_size: '9007199254740993',
    info_hash_v1: 'a'.repeat(40),
    info_hash_v2: null,
  })

  const paused = repository.create({
    id: '22222222-2222-4222-8222-222222222222',
    engine_id: 72,
    name: 'Paused Test ISO',
    torrent_path: paths.paused,
    save_path: 'C:/bitt-test/downloads',
    total_size: '0',
    info_hash_v1: null,
    info_hash_v2: 'b'.repeat(64),
  })

  assert.equal(repository.updateDesiredState(active.id, 'active'), true)

  return { activeId: active.id, pausedId: paused.id }
}

function installFakeEngine(mode) {
  engineClient.completeEngineRecovery = async () => {
    calls.push({ method: 'complete_recovery', params: {} })
    if (mode === 'ack-failure') throw new Error('Simulated acknowledgement failure')
  }

  engineClient.sendRecoveryEngineRequest = async (method, params = {}) => {
    calls.push({ method, params })

    if (method === 'add_torrent') {
      const active = params.torrentPath === paths.active
      const torrentId = active ? 501 : 502

      if (mode === 'add-failure' && active) {
        throw new Error('Simulated add failure')
      }

      if (mode === 'invalid-response' && active) {
        return {
          success: true,
          torrentId: 'invalid',
          added: true,
          alreadyExists: false,
        }
      }

      if (mode === 'already-exists' && active) {
        return {
          success: true,
          torrentId,
          added: false,
          alreadyExists: true,
        }
      }

      createdIds.add(torrentId)

      if (mode === 'shutdown-cancel') continueRecovery = false

      return {
        success: true,
        torrentId,
        added: true,
        alreadyExists: false,
      }
    }

    if (method === 'resume_torrent') {
      if (
        ['resume-failure', 'already-exists', 'cleanup-failure'].includes(mode) &&
        params.torrentId === 501
      ) {
        throw new Error('Simulated resume failure')
      }

      return { success: true }
    }

    if (method === 'remove_torrent') {
      if (mode === 'cleanup-failure') {
        throw new Error('Simulated cleanup failure')
      }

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

  if (!stage.startsWith('recover:')) {
    throw new Error(`Unknown stage: ${stage}`)
  }

  const mode = stage.slice('recover:'.length)
  installFakeEngine(mode)

  if (mode === 'zero') {
    // Initialize the isolated database with no torrent records.
    repository.findAll()
  }

  let recoveryError = null

  try {
    await recoverTorrentsAndAcknowledge(
      () => mode === 'stale-generation'
        ? ++generationCheckCount < 8
        : currentGeneration,
      () => continueRecovery
    )
  } catch (error) {
    recoveryError = error instanceof Error ? error.message : String(error)
  }

  return {
    rows: repository.findAll(),
    calls,
    createdIds: [...createdIds],
    recoveryError,
    completionCalls: calls.filter(call => call.method === 'complete_recovery'),
  }
}

main()
  .then(result => {
    dbModule.closeDatabase()
    process.stdout.write(`${JSON.stringify(result)}\n`)
  })
  .catch(error => {
    process.stderr.write(`${error.stack || error}\n`)
    process.exitCode = 1

    try {
      dbModule.closeDatabase()
    } catch {
      // Preserve the original failure.
    }
  })
