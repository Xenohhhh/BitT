
import { useEffect, useState } from 'react'

import type {
  TorrentWithStatistics,
} from '../types/torrent.types'
import {
  isValidStatisticsVersion,
  normalizeInstanceId,
} from '../utils/snapshot.ordering'

export type TorrentConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'

interface UseTorrentEventsOptions {
  onUpdate: (
    torrents: TorrentWithStatistics[],
    version: number,
    instanceId: string | null,
  ) => boolean | void
  onSession?: (instanceId: string) => void
  onError?: () => void
}

const EVENTS_URL = import.meta.env.DEV
  ? '/api/torrents/events'
  : 'http://127.0.0.1:3000/api/torrents/events'

const RECONNECT_DELAYS_MS = [1000, 2000, 3000]
const SSE_STALL_TIMEOUT_MS = 10_000
const SSE_WATCHDOG_INTERVAL_MS = 1_000

let nextEffectGeneration = 0
let nextSourceGeneration = 0

function diagLog(event: string, details: Record<string, unknown>): void {
  console.info('[SSE-DIAG]', {
    ts: new Date().toISOString(),
    event,
    ...details,
  })
}

export function useTorrentEvents({
  onUpdate,
  onSession,
  onError,
}: UseTorrentEventsOptions) {
  const [connectionState, setConnectionState] =
    useState<TorrentConnectionState>('connecting')

  const [lastUpdatedAt, setLastUpdatedAt] =
    useState<number | null>(null)

  useEffect(() => {
    const effectId = ++nextEffectGeneration
    let disposed = false
    let activeSource: EventSource | null = null
    let activeSourceId: number | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectAttempt = 0
let lastAcceptedSnapshotAt = performance.now()
    diagLog('effect:init', { effectId, url: EVENTS_URL })

    function clearReconnectTimer(reason: string) {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
        diagLog('reconnect:timer-cancelled', { effectId, activeSourceId, reason })
      }
    }

    function closeActiveSource(reason: string) {
      if (activeSource) {
        const closingId = activeSourceId
        const readyState = activeSource.readyState
        activeSource.onopen = null
        activeSource.onerror = null
        activeSource.close()
        activeSource = null
        activeSourceId = null
        diagLog('source:closed', { effectId, sourceId: closingId, readyState, reason })
      }
    }

    function scheduleReconnect() {
      if (disposed || reconnectTimer !== null || activeSource !== null) {
        diagLog('reconnect:schedule-skipped', {
          effectId,
          disposed,
          hasTimer: reconnectTimer !== null,
          hasActiveSource: activeSource !== null,
        })
        return
      }

      const delayIndex = Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
      const waitMs = RECONNECT_DELAYS_MS[delayIndex]
      reconnectAttempt += 1

      diagLog('reconnect:scheduled', {
        effectId,
        mode: 'explicit-recreation',
        attempt: reconnectAttempt,
        waitMs,
      })

      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        diagLog('reconnect:timer-fired', { effectId, disposed, attempt: reconnectAttempt })
        if (!disposed) {
          connect('explicit-reconnect')
        }
      }, waitMs)
    }

    function connect(trigger: string) {
      if (disposed) {
        diagLog('source:connect-skipped-disposed', { effectId, trigger })
        return
      }

      clearReconnectTimer('before-connect')
      closeActiveSource('before-connect')

      let sessionInstanceId: string | null = null
      const sourceId = ++nextSourceGeneration
      const source = new EventSource(EVENTS_URL)
      activeSource = source
      activeSourceId = sourceId
      lastAcceptedSnapshotAt = performance.now()

      diagLog('source:created', {
        effectId,
        sourceId,
        trigger,
        url: EVENTS_URL,
        readyState: source.readyState,
      })

      const isCurrentSource = () => !disposed && activeSource === source

      source.onopen = () => {
        if (!isCurrentSource()) {
          diagLog('source:onopen-ignored', {
            effectId,
            sourceId,
            disposed,
            superseded: activeSource !== source,
            readyState: source.readyState,
          })
          return
        }

        diagLog('source:onopen', {
          effectId,
          sourceId,
          readyState: source.readyState,
          sessionInstanceId,
        })

        reconnectAttempt = 0
        clearReconnectTimer('onopen')
        setConnectionState('connected')
      }

      source.addEventListener('session', event => {
        if (!isCurrentSource()) {
          diagLog('session:ignored', {
            effectId,
            sourceId,
            disposed,
            superseded: activeSource !== source,
            readyState: source.readyState,
          })
          return
        }

        try {
          const rawData = (event as MessageEvent).data
          const payload: unknown = JSON.parse(rawData)

          if (typeof payload !== 'object' || payload === null) {
            throw new Error('Invalid session event payload')
          }

          const instanceId = normalizeInstanceId(
            (payload as Record<string, unknown>).instanceId,
          )

          if (instanceId === null) {
            throw new Error('Invalid backend instanceId in session event')
          }

          const previousSessionInstanceId = sessionInstanceId
          sessionInstanceId = instanceId

          diagLog('session:received', {
            effectId,
            sourceId,
            previousSessionInstanceId,
            incomingInstanceId: instanceId,
            forwardingToApp: typeof onSession === 'function',
          })

          onSession?.(instanceId)
        } catch (error) {
          diagLog('session:parse-failed', {
            effectId,
            sourceId,
            error: error instanceof Error ? error.message : String(error),
          })
          console.error('Failed to parse torrent SSE session event:', error)
        }
      })

      source.addEventListener('torrents', event => {
        if (!isCurrentSource()) {
          diagLog('torrents:ignored', {
            effectId,
            sourceId,
            disposed,
            superseded: activeSource !== source,
            readyState: source.readyState,
          })
          return
        }

        try {
          const torrents: unknown = JSON.parse(
            (event as MessageEvent).data,
          )

          if (!Array.isArray(torrents)) {
            diagLog('torrents:early-return', {
              effectId,
              sourceId,
              reason: 'payload_not_array',
            })
            throw new Error('Invalid torrent event payload')
          }

          const rawEventId = (event as MessageEvent).lastEventId
          const eventVersion =
            typeof rawEventId === 'string' && rawEventId.trim().length > 0
              ? Number(rawEventId)
              : NaN

          if (!isValidStatisticsVersion(eventVersion)) {
            diagLog('torrents:early-return', {
              effectId,
              sourceId,
              rawEventId,
              parsedVersion: eventVersion,
              sessionInstanceId,
              torrentCount: torrents.length,
              reason: 'invalid_version',
            })
            console.warn('Ignoring torrent SSE event with invalid version:', rawEventId)
            return
          }

          const applied = onUpdate(
            torrents as TorrentWithStatistics[],
            eventVersion,
            sessionInstanceId,
          )

          diagLog('torrents:received', {
            effectId,
            sourceId,
            rawEventId,
            parsedVersion: eventVersion,
            sessionInstanceId,
            torrentCount: torrents.length,
            onUpdateReturned: applied,
          })

          if (applied === false) {
            diagLog('torrents:early-return', {
              effectId,
              sourceId,
              rawEventId,
              parsedVersion: eventVersion,
              sessionInstanceId,
              reason: 'onUpdate_returned_false',
            })
            return
          }

          const updatedAt = Date.now()
lastAcceptedSnapshotAt = performance.now()
          reconnectAttempt = 0
          clearReconnectTimer('torrents-applied')
          setLastUpdatedAt(updatedAt)
          setConnectionState('connected')

          diagLog('torrents:applied', {
            effectId,
            sourceId,
            parsedVersion: eventVersion,
            sessionInstanceId,
            lastUpdatedAt: updatedAt,
          })
        } catch (error) {
          diagLog('torrents:parse-failed', {
            effectId,
            sourceId,
            error: error instanceof Error ? error.message : String(error),
          })
          console.error('Failed to parse torrent SSE event:', error)
        }
      })

      source.onerror = () => {
        if (!isCurrentSource()) {
          diagLog('source:onerror-ignored', {
            effectId,
            sourceId,
            disposed,
            superseded: activeSource !== source,
            readyState: source.readyState,
          })
          return
        }

        if (source.readyState === EventSource.CLOSED) {
          diagLog('source:onerror', {
            effectId,
            sourceId,
            readyState: source.readyState,
            mode: 'closed-explicit-recreation',
            sessionInstanceId,
          })
          closeActiveSource('onerror-closed')
          setConnectionState('disconnected')
          scheduleReconnect()
        } else {
          diagLog('source:onerror', {
            effectId,
            sourceId,
            readyState: source.readyState,
            mode: 'native-reconnect',
            sessionInstanceId,
          })
          // Keep the EventSource open so the browser retries natively while CONNECTING.
          setConnectionState('reconnecting')
        }

        onError?.()
      }
    }

    connect('initial')
    const watchdogTimer = setInterval(() => {
  if (disposed || activeSource === null) {
    return
  }

  const elapsedMs =
    performance.now() - lastAcceptedSnapshotAt

  if (elapsedMs < SSE_STALL_TIMEOUT_MS) {
    return
  }

  diagLog('watchdog:stall-detected', {
    effectId,
    sourceId: activeSourceId,
    readyState: activeSource.readyState,
    elapsedMs,
  })

  closeActiveSource('watchdog-stall')
  setConnectionState('reconnecting')
  scheduleReconnect()

  onError?.()
}, SSE_WATCHDOG_INTERVAL_MS)

    return () => {
      diagLog('effect:cleanup', { effectId, activeSourceId })
      disposed = true
      clearInterval(watchdogTimer)
      clearReconnectTimer('effect-cleanup')
      closeActiveSource('effect-cleanup')
    }
  }, [onUpdate, onSession, onError])

  return {
    connectionState,
    lastUpdatedAt,
  }
}
