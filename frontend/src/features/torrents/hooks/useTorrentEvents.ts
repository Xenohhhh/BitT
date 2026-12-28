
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
    let disposed = false
    let activeSource: EventSource | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectAttempt = 0
    let lastAcceptedSnapshotAt = performance.now()

    function clearReconnectTimer() {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
    }

    function closeActiveSource() {
      if (activeSource) {
        activeSource.onopen = null
        activeSource.onerror = null
        activeSource.close()
        activeSource = null
      }
    }

    function scheduleReconnect() {
      if (disposed || reconnectTimer !== null || activeSource !== null) {
        return
      }

      const delayIndex = Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
      const waitMs = RECONNECT_DELAYS_MS[delayIndex]
      reconnectAttempt += 1

      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        if (!disposed) {
          connect()
        }
      }, waitMs)
    }

    function connect() {
      if (disposed) {
        return
      }

      clearReconnectTimer()
      closeActiveSource()

      let sessionInstanceId: string | null = null
      const source = new EventSource(EVENTS_URL)
      activeSource = source
      lastAcceptedSnapshotAt = performance.now()

      const isCurrentSource = () => !disposed && activeSource === source

      source.onopen = () => {
        if (!isCurrentSource()) {
          return
        }

        reconnectAttempt = 0
        clearReconnectTimer()
        setConnectionState('connected')
      }

      source.addEventListener('session', event => {
        if (!isCurrentSource()) {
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

          sessionInstanceId = instanceId

          onSession?.(instanceId)
        } catch (error) {
          console.error('Failed to parse torrent SSE session event:', error)
        }
      })

      source.addEventListener('torrents', event => {
        if (!isCurrentSource()) {
          return
        }

        try {
          const torrents: unknown = JSON.parse(
            (event as MessageEvent).data,
          )

          if (!Array.isArray(torrents)) {
            throw new Error('Invalid torrent event payload')
          }

          const rawEventId = (event as MessageEvent).lastEventId
          const eventVersion =
            typeof rawEventId === 'string' && rawEventId.trim().length > 0
              ? Number(rawEventId)
              : NaN

          if (!isValidStatisticsVersion(eventVersion)) {
            console.warn('Ignoring torrent SSE event with invalid version:', rawEventId)
            return
          }

          const applied = onUpdate(
            torrents as TorrentWithStatistics[],
            eventVersion,
            sessionInstanceId,
          )

          if (applied === false) {
            return
          }

          const updatedAt = Date.now()
          lastAcceptedSnapshotAt = performance.now()
          reconnectAttempt = 0
          clearReconnectTimer()
          setLastUpdatedAt(updatedAt)
          setConnectionState('connected')
        } catch (error) {
          console.error('Failed to parse torrent SSE event:', error)
        }
      })

      source.onerror = () => {
        if (!isCurrentSource()) {
          return
        }

        if (source.readyState === EventSource.CLOSED) {
          closeActiveSource()
          setConnectionState('disconnected')
          scheduleReconnect()
        } else {
          // Keep the EventSource open so the browser retries natively while CONNECTING.
          setConnectionState('reconnecting')
        }

        onError?.()
      }
    }

    connect()
    const watchdogTimer = setInterval(() => {
      if (disposed || activeSource === null) {
        return
      }

      const elapsedMs = performance.now() - lastAcceptedSnapshotAt

      if (elapsedMs < SSE_STALL_TIMEOUT_MS) {
        return
      }

      closeActiveSource()
      setConnectionState('reconnecting')
      scheduleReconnect()

      onError?.()
    }, SSE_WATCHDOG_INTERVAL_MS)

    return () => {
      disposed = true
      clearInterval(watchdogTimer)
      clearReconnectTimer()
      closeActiveSource()
    }
  }, [onUpdate, onSession, onError])

  return {
    connectionState,
    lastUpdatedAt,
  }
}
