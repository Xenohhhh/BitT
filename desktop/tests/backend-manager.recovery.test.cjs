'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')
const path = require('node:path')

const managerPath = path.resolve(__dirname, '../dist/services/backend-manager.js')

function createFakeChild(pid) {
  const child = new EventEmitter()
  child.pid = pid
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = {
    write() {
      // Simulate graceful exit shortly after SHUTDOWN command.
      queueMicrotask(() => child.simulateExit(0, null))
    },
  }
  child.kill = () => {
    child.simulateExit(null, 'SIGTERM')
  }
  child.simulateExit = (code = 1, signal = null) => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.exitCode = code
    child.signalCode = signal
    child.emit('exit', code, signal)
  }
  return child
}

/**
 * Loads a fresh copy of backend-manager.js with mocked electron, child_process,
 * fetch, and accelerated timers (1ms tick scaling) so recovery logic runs fast.
 */
function loadBackendManager({ spawnImpl, fetchImpl } = {}) {
  delete require.cache[managerPath]

  const spawned = []
  const originalLoad = Module._load
  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout

  const activeTimers = new Set()
  const scheduledDelays = []

  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    scheduledDelays.push(ms)
    // Scale long recovery delays down so tests finish quickly while preserving
    // ordering (e.g., 1000ms -> 5ms, 2000ms -> 10ms, 4000ms -> 20ms, 60000ms -> 80ms).
    const scaled =
      ms >= 60_000 ? 80 :
        ms >= 1000 ? Math.max(5, Math.floor(ms / 200)) :
          Math.min(ms, 5)
    const handle = originalSetTimeout(() => {
      activeTimers.delete(handle)
      fn(...args)
    }, scaled)
    activeTimers.add(handle)
    return handle
  }

  globalThis.clearTimeout = (handle) => {
    activeTimers.delete(handle)
    return originalClearTimeout(handle)
  }

  globalThis.fetch =
    fetchImpl ??
    (async () => ({
      ok: true,
      async json() {
        return { success: true, service: 'bitt-backend', status: 'UP' }
      },
    }))

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getPath: () => path.resolve(__dirname, '..'),
        },
      }
    }
    if (request === 'node:child_process') {
      return {
        spawn: (...args) => {
          const index = spawned.length
          const child = spawnImpl ? spawnImpl(index, ...args) : createFakeChild(1000 + index)
          spawned.push(child)
          return child
        },
      }
    }
    return originalLoad.call(this, request, parent, isMain)
  }

  const manager = require(managerPath)

  const restore = () => {
    Module._load = originalLoad
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    for (const handle of activeTimers) {
      originalClearTimeout(handle)
    }
    activeTimers.clear()
  }

  return { manager, spawned, activeTimers, scheduledDelays, restore }
}

const realDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await realDelay(5)
  }
  throw new Error('Timed out waiting for condition')
}

test('repeated crashes within stable runtime consume remaining retries and recover', async () => {
  const env = loadBackendManager()
  try {
    await env.manager.startBackend()
    assert.equal(env.spawned.length, 1)

    // Initial backend crashes -> triggers attempt 1.
    env.spawned[0].simulateExit(1)
    await waitFor(() => env.spawned.length === 2 && env.manager.isBackendRunning())

    // Recovered backend #1 crashes before stable runtime -> must trigger attempt 2.
    env.spawned[1].simulateExit(1)
    await waitFor(() => env.spawned.length === 3 && env.manager.isBackendRunning())

    // Recovered backend #2 stays alive past stable runtime.
    await realDelay(120)
    assert.equal(env.manager.isBackendRunning(), true)
    assert.equal(env.spawned.length, 3)

    // After stable runtime resets the retry counter, another crash recovers again.
    env.spawned[2].simulateExit(1)
    await waitFor(() => env.spawned.length === 4 && env.manager.isBackendRunning())

    await env.manager.stopBackend()
  } finally {
    env.restore()
  }
})

test('recovery exhausts MAX_RESTART_ATTEMPTS and stops spawning', async () => {
  const env = loadBackendManager()
  try {
    await env.manager.startBackend()
    assert.equal(env.spawned.length, 1)

    // Crash initial backend + all 3 recovered backends before stable runtime.
    env.spawned[0].simulateExit(1)
    await waitFor(() => env.spawned.length === 2 && env.manager.isBackendRunning())
    env.spawned[1].simulateExit(1)
    await waitFor(() => env.spawned.length === 3 && env.manager.isBackendRunning())
    env.spawned[2].simulateExit(1)
    await waitFor(() => env.spawned.length === 4 && env.manager.isBackendRunning())
    env.spawned[3].simulateExit(1)

    await realDelay(100)
    // 1 initial + 3 retries = 4 total spawns, no 5th spawn.
    assert.equal(env.spawned.length, 4)
    assert.equal(env.manager.isBackendRunning(), false)

    await env.manager.stopBackend()
  } finally {
    env.restore()
  }
})

test('shutdown during recovery backoff cancels timer and prevents spawn', async () => {
  const env = loadBackendManager()
  try {
    await env.manager.startBackend()
    assert.equal(env.spawned.length, 1)

    // Crash backend to enter the 1000ms backoff delay (scaled to ~5ms).
    env.spawned[0].simulateExit(1)
    // Immediately stop before backoff completes.
    await env.manager.stopBackend()

    await realDelay(60)
    assert.equal(env.spawned.length, 1)
    assert.equal(env.manager.isBackendRunning(), false)
  } finally {
    env.restore()
  }
})

test('shutdown during stable-runtime monitoring cancels timer promptly and does not respawn', async () => {
  const env = loadBackendManager()
  try {
    await env.manager.startBackend()
    env.spawned[0].simulateExit(1)
    await waitFor(() => env.spawned.length === 2 && env.manager.isBackendRunning())

    const stopStart = Date.now()
    await env.manager.stopBackend()
    const elapsed = Date.now() - stopStart

    // Should exit promptly (well before the 80ms scaled stable-runtime timer).
    assert.ok(elapsed < 60, `Expected prompt shutdown, took ${elapsed}ms`)
    assert.equal(env.spawned.length, 2)
    assert.equal(env.manager.isBackendRunning(), false)
    assert.equal(env.activeTimers.size, 0)
  } finally {
    env.restore()
  }
})

test('startup failure during recovery does not leave lifecycle stuck', async () => {
  let attempt = 0
  const env = loadBackendManager({
    spawnImpl: (index) => {
      attempt += 1
      const child = createFakeChild(2000 + index)
      // Fail the first recovery spawn immediately with a spawn error.
      if (attempt === 2) {
        queueMicrotask(() => child.emit('error', new Error('Simulated spawn failure')))
      }
      return child
    },
  })
  try {
    await env.manager.startBackend()
    env.spawned[0].simulateExit(1)

    // Attempt 1 fails spawn, attempt 2 succeeds.
    await waitFor(() => env.spawned.length === 3 && env.manager.isBackendRunning())
    await env.manager.stopBackend()
  } finally {
    env.restore()
  }
})
