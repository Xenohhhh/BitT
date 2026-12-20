
import { useEffect, useState } from 'react'

import type {
  TorrentWithStatistics,
} from '../types/torrent.types'

export type TorrentConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'

interface UseTorrentEventsOptions {
  onUpdate: (torrents: TorrentWithStatistics[]) => void
  onError?: () => void
}

const RECONNECT_DELAY = 3000

const EVENTS_URL = import.meta.env.DEV
  ? '/api/torrents/events'
  : 'http://127.0.0.1:3000/api/torrents/events'

export function useTorrentEvents({
  onUpdate,
  onError,
}: UseTorrentEventsOptions) {
  const [connectionState, setConnectionState] =
    useState<TorrentConnectionState>('connecting')

  const [lastUpdatedAt, setLastUpdatedAt] =
    useState<number | null>(null)

  useEffect(() => {
    let eventSource: EventSource | null = null

    let reconnectTimer:
      ReturnType<typeof setTimeout> | null = null

    let disposed = false

    function connect() {
      if (disposed) return

      eventSource?.close()

      const source = new EventSource(EVENTS_URL)

      eventSource = source

      source.onopen = () => {
        if (disposed || eventSource !== source) return

        setConnectionState('connected')
      }

      source.addEventListener('torrents', event => {
        if (disposed || eventSource !== source) return

        try {
          const torrents: unknown = JSON.parse(
            (event as MessageEvent).data,
          )

          if (!Array.isArray(torrents)) {
            throw new Error(
              'Invalid torrent event payload',
            )
          }

          onUpdate(
            torrents as TorrentWithStatistics[],
          )

          setLastUpdatedAt(Date.now())
          setConnectionState('connected')
        } catch (error) {
          console.error(
            'Failed to parse torrent SSE event:',
            error,
          )
        }
      })

      source.onerror = () => {
        if (disposed || eventSource !== source) return

        source.close()
        eventSource = null

        setConnectionState('reconnecting')

        if (reconnectTimer === null) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null
            connect()
          }, RECONNECT_DELAY)
        }

        onError?.()
      }
    }

    connect()

    return () => {
      disposed = true

      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer)
      }

      eventSource?.close()
      eventSource = null
    }
  }, [onUpdate, onError])

  return {
    connectionState,
    lastUpdatedAt,
  }
}