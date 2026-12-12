
import { useEffect } from 'react'
import type { TorrentWithStatistics } from '../types/torrent.types'

interface UseTorrentEventsOptions {
  onUpdate: (torrents: TorrentWithStatistics[]) => void
  onError?: () => void
}

export function useTorrentEvents({
  onUpdate,
  onError,
}: UseTorrentEventsOptions) {
  useEffect(() => {
    const eventSource = new EventSource('/api/torrents/events')

    eventSource.addEventListener('torrents', event => {
      try {
        const torrents = JSON.parse(
          (event as MessageEvent).data,
        ) as TorrentWithStatistics[]

        onUpdate(torrents)
      } catch (error) {
        console.error('Failed to parse torrent SSE event:', error)
      }
    })

    eventSource.onerror = () => {
      onError?.()
    }

    return () => {
      eventSource.close()
    }
  }, [onUpdate, onError])
}
