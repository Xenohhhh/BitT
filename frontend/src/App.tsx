
import './App.css'
import { useEffect, useMemo, useState, useCallback, useRef } from 'react'
import {
  formatBytes,
  formatSpeed,
  formatProgress,
} from './features/torrents/utils/torrent.formatters'
import type { TorrentConnectionState } from './features/torrents/hooks/useTorrentEvents'
import {
  addTorrent,
  getTorrents,
  pauseTorrent,
  resumeTorrent,
  removeTorrent,
  getTorrentById,
} from './features/torrents/services/torrent.api'

import type {
  TorrentWithStatistics,
  TorrentDetails,
} from './features/torrents/types/torrent.types'

import {
  getTorrentDisplayStatus,
  getTorrentErrorMessage,
  shouldResumeTorrent,
} from './features/torrents/utils/torrent.status'

import { useTorrentEvents } from './features/torrents/hooks/useTorrentEvents'
import {
  acceptSnapshotWithReason,
  activateBackendInstanceWithReason,
  createSnapshotOrderState,
} from './features/torrents/utils/snapshot.ordering'

function diagLog(event: string, details: Record<string, unknown>): void {
  console.info('[SSE-DIAG]', {
    ts: new Date().toISOString(),
    event,
    ...details,
  })
}

const CONNECTION_ERROR_MESSAGE = 'Unable to connect to the BitT backend.'
const RECONNECT_ERROR_MESSAGE = 'Unable to refresh torrent data after reconnecting.'

function clearTransientConnectionError(previous: string): string {
  return previous === CONNECTION_ERROR_MESSAGE ||
    previous === RECONNECT_ERROR_MESSAGE
    ? ''
    : previous
}

type Filter = 'all' | 'active' | 'paused'

function getAddTorrentErrorMessage(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'response' in error &&
    typeof error.response === 'object' &&
    error.response !== null &&
    'data' in error.response &&
    typeof error.response.data === 'object' &&
    error.response.data !== null &&
    'message' in error.response.data &&
    typeof error.response.data.message === 'string'
  ) {
    return error.response.data.message
  }

  return error instanceof Error
    ? error.message
    : 'Failed to add torrent.'
}

function getRequestErrorMessage(error: unknown, fallback: string): string {
  if (
    typeof error === 'object' && error !== null &&
    'response' in error && typeof error.response === 'object' &&
    error.response !== null && 'data' in error.response &&
    typeof error.response.data === 'object' && error.response.data !== null &&
    'message' in error.response.data && typeof error.response.data.message === 'string'
  ) {
    return error.response.data.message
  }

  return error instanceof Error ? error.message : fallback
}

function App() {
  const [torrents, setTorrents] = useState<TorrentWithStatistics[]>([])
  const snapshotOrderRef = useRef(createSnapshotOrderState())
  const previousConnectionState = useRef<TorrentConnectionState>('connecting')

  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const [showAdd, setShowAdd] = useState(false)
  const [torrentPath, setTorrentPath] = useState('')
  const [savePath, setSavePath] = useState('')
  const [defaultDownloadPath, setDefaultDownloadPath] = useState('')
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)

  const [selectedTorrent, setSelectedTorrent] =
    useState<TorrentDetails | null>(null)
  const [showDetails, setShowDetails] = useState(false)
  const [removalTarget, setRemovalTarget] = useState<TorrentWithStatistics | null>(null)
  const [confirmDeleteFiles, setConfirmDeleteFiles] = useState(false)

  const liveSelectedTorrent = useMemo(() => {
    if (!selectedTorrent) {
      return null
    }

    return torrents.find(
      torrent => torrent.id === selectedTorrent.id,
    ) ?? null
  }, [torrents, selectedTorrent])

  // Handle backend session announcements from SSE.
  const handleBackendSession = useCallback((instanceId: string) => {
    const decision = activateBackendInstanceWithReason(snapshotOrderRef.current, instanceId)
    diagLog('order:session', {
      source: 'sse-session',
      incomingInstanceId: instanceId,
      accepted: decision.accepted,
      reason: decision.reason ?? null,
      transitioned: decision.transitioned,
      previousInstanceId: decision.previousInstanceId,
      currentInstanceId: decision.currentInstanceId,
      retiredInstanceIds: decision.retiredInstanceIds,
    })
  }, [])

  // Handle incoming SSE updates.
  const handleTorrentUpdate = useCallback(
    (
      updatedTorrents: TorrentWithStatistics[],
      version: number,
      instanceId: string | null,
    ): boolean => {
      const decision = acceptSnapshotWithReason(snapshotOrderRef.current, { instanceId, version })
      diagLog('order:snapshot', {
        source: 'sse',
        incomingInstanceId: instanceId,
        incomingVersion: version,
        torrentCount: updatedTorrents.length,
        accepted: decision.accepted,
        reason: decision.reason ?? null,
        transitionedInstance: decision.transitionedInstance ?? false,
        previousInstanceId: decision.previousInstanceId,
        currentInstanceId: decision.currentInstanceId,
        previousVersion: decision.previousVersion,
        currentVersion: decision.currentVersion,
        retiredInstanceIds: decision.retiredInstanceIds,
      })

      if (!decision.accepted) {
        return false
      }

      setTorrents(updatedTorrents)
      setLoading(false)

      setError(clearTransientConnectionError)

      return true
    },
    [],
  )

  // Establish the SSE connection.
  const { connectionState, lastUpdatedAt } = useTorrentEvents({
    onUpdate: handleTorrentUpdate,
    onSession: handleBackendSession,
  })

  // Refresh the snapshot when the SSE connection recovers.
  useEffect(() => {
    const previousState = previousConnectionState.current
    previousConnectionState.current = connectionState

    if (previousState !== connectionState) {
      diagLog('state:connection', {
        previousConnectionState: previousState,
        connectionState,
      })
    }

    const hasReconnected =
      previousState === 'reconnecting' ||
      previousState === 'disconnected'

    if (connectionState !== 'connected' || !hasReconnected) {
      return
    }

    let cancelled = false

    async function refreshAfterReconnect() {
      diagLog('rest:reconnect-start', {
        previousConnectionState: previousState,
        connectionState,
      })

      try {
        const snapshot = await getTorrents()

        if (cancelled) {
          diagLog('rest:reconnect-cancelled', {
            incomingInstanceId: snapshot.instanceId,
            incomingVersion: snapshot.version,
          })
          return
        }

        const decision = acceptSnapshotWithReason(snapshotOrderRef.current, {
          instanceId: snapshot.instanceId,
          version: snapshot.version,
        })
        diagLog('order:snapshot', {
          source: 'rest-reconnect',
          incomingInstanceId: snapshot.instanceId,
          incomingVersion: snapshot.version,
          torrentCount: snapshot.torrents.length,
          accepted: decision.accepted,
          reason: decision.reason ?? null,
          transitionedInstance: decision.transitionedInstance ?? false,
          previousInstanceId: decision.previousInstanceId,
          currentInstanceId: decision.currentInstanceId,
          previousVersion: decision.previousVersion,
          currentVersion: decision.currentVersion,
          retiredInstanceIds: decision.retiredInstanceIds,
        })

        if (decision.accepted) {
          setTorrents(snapshot.torrents)
        }

        setLoading(false)
        setError(clearTransientConnectionError)
      } catch (err) {
        diagLog('rest:reconnect-failed', {
          cancelled,
          error: err instanceof Error ? err.message : String(err),
        })
        if (!cancelled) {
          setError(previous => previous || RECONNECT_ERROR_MESSAGE)
        }
      }
    }

    void refreshAfterReconnect()

    return () => {
      cancelled = true
    }
  }, [connectionState])

  useEffect(() => {
    function handleSearchShortcut(event: KeyboardEvent) {
      const isMacOS = /Mac|iPhone|iPad/.test(navigator.platform)
      const modifierPressed = isMacOS
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey

      if (
        event.key.toLowerCase() !== 'k' ||
        !modifierPressed ||
        event.altKey ||
        event.shiftKey
      ) {
        return
      }

      const searchInput = searchInputRef.current

      if (!searchInput) {
        return
      }

      event.preventDefault()
      searchInput.focus()
      searchInput.select()
    }

    window.addEventListener('keydown', handleSearchShortcut, true)

    return () => {
      window.removeEventListener('keydown', handleSearchShortcut, true)
    }
  }, [])

  const [currentTime, setCurrentTime] = useState(Date.now)

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(Date.now())
    }, 1000)

    return () => clearInterval(timer)
  }, [])

  const statisticsAge = lastUpdatedAt === null
    ? null
    : Math.max(0, currentTime - lastUpdatedAt)

  const statisticsStale =
    connectionState !== 'connected' ||
    statisticsAge === null ||
    statisticsAge > 5000

  const previousStaleRef = useRef(statisticsStale)
  useEffect(() => {
    if (previousStaleRef.current !== statisticsStale) {
      diagLog('state:stale', {
        previousStale: previousStaleRef.current,
        statisticsStale,
        connectionState,
        lastUpdatedAt,
        statisticsAge,
      })
      previousStaleRef.current = statisticsStale
    }
  }, [statisticsStale, connectionState, lastUpdatedAt, statisticsAge])

  const connectionLabels = {
    connecting: 'Connecting',
    connected: 'Live updates connected',
    reconnecting: 'Reconnecting',
    disconnected: 'Disconnected',
  }

  const connectionLabel =
    connectionState === 'connected' && statisticsStale
      ? 'Waiting for statistics'
      : connectionLabels[connectionState]

  const connectionClass =
    connectionState === 'connected' && statisticsStale
      ? 'connection-reconnecting'
      : `connection-${connectionState}`

  // Load torrent data.
  async function loadTorrents() {
    try {
      const snapshot = await getTorrents()

      const decision = acceptSnapshotWithReason(snapshotOrderRef.current, {
        instanceId: snapshot.instanceId,
        version: snapshot.version,
      })
      diagLog('order:snapshot', {
        source: 'rest-load',
        incomingInstanceId: snapshot.instanceId,
        incomingVersion: snapshot.version,
        torrentCount: snapshot.torrents.length,
        accepted: decision.accepted,
        reason: decision.reason ?? null,
        transitionedInstance: decision.transitionedInstance ?? false,
        previousInstanceId: decision.previousInstanceId,
        currentInstanceId: decision.currentInstanceId,
        previousVersion: decision.previousVersion,
        currentVersion: decision.currentVersion,
        retiredInstanceIds: decision.retiredInstanceIds,
      })

      if (decision.accepted) {
        setTorrents(snapshot.torrents)
      }

      setError(clearTransientConnectionError)
    } catch {
      setError(CONNECTION_ERROR_MESSAGE)
    } finally {
      setLoading(false)
    }
  }

  // Initial torrent data.
  useEffect(() => {
    let cancelled = false

    getTorrents()
      .then(snapshot => {
        if (!cancelled) {
          const decision = acceptSnapshotWithReason(snapshotOrderRef.current, {
            instanceId: snapshot.instanceId,
            version: snapshot.version,
          })
          diagLog('order:snapshot', {
            source: 'rest-initial',
            incomingInstanceId: snapshot.instanceId,
            incomingVersion: snapshot.version,
            torrentCount: snapshot.torrents.length,
            accepted: decision.accepted,
            reason: decision.reason ?? null,
            transitionedInstance: decision.transitionedInstance ?? false,
            previousInstanceId: decision.previousInstanceId,
            currentInstanceId: decision.currentInstanceId,
            previousVersion: decision.previousVersion,
            currentVersion: decision.currentVersion,
            retiredInstanceIds: decision.retiredInstanceIds,
          })

          if (decision.accepted) {
            setTorrents(snapshot.torrents)
          }

          setError(clearTransientConnectionError)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(CONNECTION_ERROR_MESSAGE)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [])

  // Get the default download directory from Electron.
  useEffect(() => {
    if (typeof window.desktop === 'undefined') {
      return
    }

    let cancelled = false

    window.desktop.dialogs.getDefaultDownloadDirectory()
      .then(directory => {
        if (!cancelled && directory) {
          setDefaultDownloadPath(directory)
          setSavePath(previous => previous || directory)
        }
      })
      .catch(() => {
        // Manual paths remain available if the desktop lookup fails.
      })

    return () => {
      cancelled = true
    }
  }, [])

  // Calculate torrent counts.
  const counts = useMemo(() => ({
    all: torrents.length,
    active: torrents.filter(
      t => t.desired_state === 'active',
    ).length,
    paused: torrents.filter(
      t => t.desired_state === 'paused',
    ).length,
  }), [torrents])

  const aggregateStats = useMemo(() => {
    return torrents.reduce(
      (totals, torrent) => {
        const status = torrent.engineStatus

        if (!status) {
          return totals
        }

        totals.downloadRate += status.downloadRate
        totals.uploadRate += status.uploadRate
        totals.availableCount += 1

        return totals
      },
      {
        downloadRate: 0,
        uploadRate: 0,
        availableCount: 0,
      },
    )
  }, [torrents])

  // Apply filters and search.
  const filteredTorrents = useMemo(() => {
    return torrents.filter(torrent => {
      const matchesFilter =
        filter === 'all' || torrent.desired_state === filter

      const matchesSearch =
        torrent.name.toLowerCase().includes(search.toLowerCase())

      return matchesFilter && matchesSearch
    })
  }, [torrents, filter, search])

  // Add torrent.
  async function handleAddTorrent(e: React.FormEvent) {
    e.preventDefault()

    if (!torrentPath.trim() || !savePath.trim()) return

    setAddError('')

    try {
      setAdding(true)

      await addTorrent({
        torrentPath: torrentPath.trim(),
        savePath: savePath.trim(),
      })

      setTorrentPath('')
      setSavePath(defaultDownloadPath)
      setAddError('')
      setShowAdd(false)

      await loadTorrents()
    } catch (err) {
      setAddError(getAddTorrentErrorMessage(err))
    } finally {
      setAdding(false)
    }
  }

  async function handleBrowseTorrent() {
    setAddError('')

    if (typeof window.desktop === 'undefined') {
      setAddError('Native torrent file selection is only available in the desktop app.')
      return
    }

    try {
      const result = await window.desktop.dialogs.openTorrentFile()

      if (result.status === 'canceled') return

      if (result.status === 'error') {
        setAddError(result.message || 'Unable to select a torrent file.')
        return
      }

      if (!result.path?.trim() || !result.path.toLowerCase().endsWith('.torrent')) {
        setAddError('Select a valid .torrent file.')
        return
      }

      setTorrentPath(result.path)
    } catch {
      setAddError('Unable to open the torrent file picker.')
    }
  }

  async function handleBrowseDownloadDirectory() {
    setAddError('')

    if (typeof window.desktop === 'undefined') {
      setAddError('Native download folder selection is only available in the desktop app.')
      return
    }

    try {
      const result = await window.desktop.dialogs.openDownloadDirectory()

      if (result.status === 'canceled') return

      if (result.status === 'error') {
        setAddError(result.message || 'Unable to select a download directory.')
        return
      }

      if (!result.path?.trim()) {
        setAddError('Select a valid download directory.')
        return
      }

      setSavePath(result.path)
    } catch {
      setAddError('Unable to open the download folder picker.')
    }
  }

  // Pause or resume torrent.
  async function handleToggle(torrent: TorrentWithStatistics) {
    try {
      setBusyId(torrent.id)

      if (shouldResumeTorrent(torrent)) {
        await resumeTorrent(torrent.id)
      } else {
        await pauseTorrent(torrent.id)
      }

      await loadTorrents()
    } catch {
      setError(`Failed to update ${torrent.name}.`)
    } finally {
      setBusyId(null)
    }
  }

  // Remove torrent.
  async function handleRemove(
    torrent: TorrentWithStatistics,
    deleteDownloadedFiles = false,
  ) {
    try {
      setBusyId(torrent.id)

      await removeTorrent(torrent.id, deleteDownloadedFiles)
      setRemovalTarget(null)
      setConfirmDeleteFiles(false)

      await loadTorrents()
    } catch (requestError) {
      setError(getRequestErrorMessage(
        requestError,
        `Failed to remove ${torrent.name}. The torrent record and files were kept where possible.`,
      ))
    } finally {
      setBusyId(null)
    }
  }

  // Open torrent details.
  async function handleDetails(id: string) {
    try {
      const details = await getTorrentById(id)

      setSelectedTorrent(details)
      setShowDetails(true)
    } catch {
      setError('Unable to retrieve torrent details.')
    }
  }

  const navItems: {
    id: Filter
    label: string
    icon: string
  }[] = [
    { id: 'all', label: 'All Torrents', icon: '▤' },
    { id: 'active', label: 'Active', icon: '↗' },
    { id: 'paused', label: 'Paused', icon: 'Ⅱ' },
  ]

  return (
    <div className="app-shell">

      {/* SIDEBAR */}
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">B</div>

          <div>
            <h1>BitT</h1>
            <p>BitTorrent Client</p>
          </div>
        </div>

        <div className="nav-section">
          <span className="nav-label">LIBRARY</span>

          {navItems.map(item => (
            <button
              key={item.id}
              className={`nav-item ${filter === item.id ? 'selected' : ''}`}
              onClick={() => setFilter(item.id)}
            >
              <span className="nav-icon">{item.icon}</span>
              <span>{item.label}</span>
              <span className="nav-count">
                {counts[item.id]}
              </span>
            </button>
          ))}
        </div>

        <div className="sidebar-bottom">
          <div className="engine-status">
            <span className={`status-dot ${connectionClass}`} />
            <span>{connectionLabel}</span>
          </div>

          <span className="version">v0.1.0</span>
        </div>
      </aside>

      {/* MAIN CONTENT */}
      <main className="main-content">

        <header className="topbar">
          <div>
            <div className="eyebrow">LIBRARY / TORRENTS</div>
            <h2>All Torrents</h2>

            <p className="subtitle">
              {counts.all} torrents
              <span>·</span>
              {counts.active} active
              <span>·</span>
              {counts.paused} paused
            </p>
          </div>

          <div className="toolbar">
            <div className="search-box">
              <span>⌕</span>

              <input
                ref={searchInputRef}
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search torrents..."
              />

              <kbd>Ctrl K</kbd>
            </div>

            <button
              className="primary-button"
              onClick={() => {
                setAddError('')
                setShowAdd(true)
              }}
            >
              <span>＋</span> Add Torrent
            </button>
          </div>
        </header>

        {/* ERROR */}
        {error && (
          <div className="error-banner">
            <span>{error}</span>

            <button onClick={() => setError('')}>
              Dismiss
            </button>
          </div>
        )}

        {statisticsStale && lastUpdatedAt !== null && (
          <div className="stale-statistics-banner" role="status">
            <span>
              Live statistics are temporarily unavailable.
              Displaying last received data.
            </span>
            <span className="statistics-age">
              Updated {Math.floor((statisticsAge ?? 0) / 1000)}s ago
            </span>
          </div>
        )}

        {/* TORRENT TABLE */}
        <section className="torrent-section">
          <div className="table-scroll">
            <table className="torrent-table">
              <thead>
                <tr>
                  <th className="name-column">NAME</th>
                  <th>STATUS</th>
                  <th>PROGRESS</th>
                  <th>DOWNLOAD</th>
                  <th>UPLOAD</th>
                  <th>SIZE</th>
                  <th>PEERS</th>
                  <th>SEEDS</th>
                  <th className="actions-column">ACTIONS</th>
                </tr>
              </thead>

              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={9} className="table-message">
                      Loading torrents...
                    </td>
                  </tr>
                ) : filteredTorrents.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="table-message">
                      <div className="empty-state">
                        <div className="empty-icon">⇩</div>

                        <h3>
                          {statisticsStale && lastUpdatedAt === null
                            ? 'Waiting for torrent data'
                            : search || filter !== 'all'
                              ? 'No matching torrents'
                              : 'Your library is empty'}
                        </h3>

                        <p>
                          {statisticsStale && lastUpdatedAt === null
                            ? 'Waiting for live data from the BitT backend.'
                            : search || filter !== 'all'
                              ? 'Try a different search term or filter.'
                              : 'Add a torrent to get started with BitT.'}
                        </p>

                        {!search && !statisticsStale && filter === 'all' && (
                          <button
                            className="primary-button"
                            onClick={() => {
                              setAddError('')
                              setShowAdd(true)
                            }}
                          >
                            ＋ Add Torrent
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ) : (
                  filteredTorrents.map(torrent => (
                    <tr key={torrent.id}>
                      <td>
                        <button
                          className="torrent-name"
                          onClick={() => void handleDetails(torrent.id)}
                          title={torrent.name}
                        >
                          <span className="file-icon">▤</span>

                          <span className="name-content">
                            <strong>{torrent.name}</strong>
                            <small>{torrent.save_path}</small>
                          </span>
                        </button>
                      </td>

                      <td>
                        <div className="torrent-status-cell">
                          <span
                            className={`status-pill ${getTorrentDisplayStatus(torrent).className}`}
                          >
                            <span className="status-dot" />
                            {getTorrentDisplayStatus(torrent).label}
                          </span>
                          {getTorrentErrorMessage(torrent) && (
                            <small className="torrent-error-message">
                              {getTorrentErrorMessage(torrent)}
                            </small>
                          )}
                        </div>
                      </td>

                      <td>
                        {torrent.engineStatus ? (
                          <div className="torrent-progress">
                            <div className="progress-label">
                              {torrent.engineStatus.checking
                                ? 'Checking files…'
                                : formatProgress(torrent.engineStatus.progress)}
                            </div>

                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{
                                  width: torrent.engineStatus.checking
                                    ? '0%'
                                    : formatProgress(torrent.engineStatus.progress),
                                }}
                              />
                            </div>

                            <small className="metric-note">
                              {formatBytes(torrent.engineStatus.totalWantedDone)}
                              {' / '}
                              {formatBytes(torrent.engineStatus.totalWanted)}
                            </small>
                          </div>
                        ) : (
                          <span className="unavailable">—</span>
                        )}
                      </td>

                      <td className="metric-value download-speed">
                        {torrent.engineStatus
                          ? formatSpeed(torrent.engineStatus.downloadRate)
                          : '—'}
                      </td>

                      <td className="metric-value upload-speed">
                        {torrent.engineStatus
                          ? formatSpeed(torrent.engineStatus.uploadRate)
                          : '—'}
                      </td>

                      <td className="metric-value">
                        {formatBytes(torrent.total_size)}
                      </td>

                      <td className="metric-value peer-count">
                        {torrent.engineStatus?.connectedPeers ?? '—'}
                      </td>

                      <td className="metric-value seed-count">
                        {torrent.engineStatus?.connectedSeeds ?? '—'}
                      </td>

                      <td>
                        <div className="row-actions">
                          <button
                            disabled={busyId === torrent.id}
                            title={shouldResumeTorrent(torrent) ? 'Resume' : 'Pause'}
                            onClick={() => void handleToggle(torrent)}
                          >
                            {busyId === torrent.id
                              ? '…'
                              : !shouldResumeTorrent(torrent)
                                ? 'Ⅱ'
                                : '▶'}
                          </button>

                          <button
                            title="Details"
                            onClick={() => void handleDetails(torrent.id)}
                          >
                            ⓘ
                          </button>

                          <button
                            disabled={busyId === torrent.id}
                            title="Remove"
                            onClick={() => {
                              setConfirmDeleteFiles(false)
                              setRemovalTarget(torrent)
                            }}
                          >
                            ×
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* BOTTOM STATUS BAR */}
        <footer className="bottom-bar">
          <div className="bottom-item">
            <span className={`status-dot ${connectionClass}`} />
            <span>{connectionLabel}</span>
          </div>

          <div className="bottom-item">
            <span className="muted">Download</span>

            <strong className="aggregate-download">
              ↓ {aggregateStats.availableCount > 0
                ? formatSpeed(aggregateStats.downloadRate)
                : '—'}
            </strong>
          </div>

          <div className="bottom-item">
            <span className="muted">Upload</span>

            <strong className="aggregate-upload">
              ↑ {aggregateStats.availableCount > 0
                ? formatSpeed(aggregateStats.uploadRate)
                : '—'}
            </strong>
          </div>

          {aggregateStats.availableCount < torrents.length && (
            <div className="bottom-item">
              <span className="muted">
                Partial statistics
              </span>
            </div>
          )}

          <div className="bottom-item">
            <span className="muted">Total torrents</span>
            <strong>{counts.all}</strong>
          </div>
        </footer>
      </main>

      {removalTarget && (
        <div
          className="modal-overlay"
          role="presentation"
          onMouseDown={event => {
            if (event.target === event.currentTarget && busyId !== removalTarget.id) {
              setRemovalTarget(null)
              setConfirmDeleteFiles(false)
            }
          }}
        >
          <section className="modal" role="dialog" aria-modal="true" aria-labelledby="remove-torrent-title">
            <div className="modal-header">
              <div>
                <span className="eyebrow">REMOVE TORRENT</span>
                <h3 id="remove-torrent-title">{removalTarget.name}</h3>
              </div>

              <button
                type="button"
                aria-label="Close remove options"
                disabled={busyId === removalTarget.id}
                onClick={() => {
                  setRemovalTarget(null)
                  setConfirmDeleteFiles(false)
                }}
              >×</button>
            </div>

            {confirmDeleteFiles ? (
              <>
                <p className="removal-warning" role="alert">
                  Permanently delete downloaded files for <strong>{removalTarget.name}</strong> from:
                  <span>{removalTarget.save_path}</span>
                  This cannot be undone. Only BitT-owned files listed in this torrent’s metadata will be deleted.
                </p>

                <div className="modal-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={busyId === removalTarget.id}
                    onClick={() => setConfirmDeleteFiles(false)}
                  >
                    Cancel file deletion
                  </button>

                  <button
                    type="button"
                    className="danger-button"
                    disabled={busyId === removalTarget.id}
                    onClick={() => void handleRemove(removalTarget, true)}
                  >
                    {busyId === removalTarget.id ? 'Removing…' : 'Permanently delete files'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>Choose what to remove. Keeping downloaded files is the safe default.</p>

                <p className="removal-save-path">
                  Download location: <strong>{removalTarget.save_path}</strong>
                </p>

                <div className="modal-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={busyId === removalTarget.id}
                    onClick={() => void handleRemove(removalTarget, false)}
                  >
                    {busyId === removalTarget.id ? 'Removing…' : 'Remove torrent only'}
                  </button>

                  <button
                    type="button"
                    className="danger-button"
                    disabled={busyId === removalTarget.id}
                    onClick={() => setConfirmDeleteFiles(true)}
                  >
                    Remove torrent and downloaded files
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {/* ADD TORRENT DIALOG */}
      {showAdd && (
        <div
          className="modal-overlay"
          onMouseDown={e => {
            if (e.target === e.currentTarget) {
              setShowAdd(false)
            }
          }}
        >
          <div className="modal">
            <div className="modal-header">
              <div>
                <span className="eyebrow">LIBRARY</span>
                <h3>Add Torrent</h3>
              </div>

              <button
                className="close-button"
                onClick={() => {
                  setAddError('')
                  setShowAdd(false)
                }}
              >
                ×
              </button>
            </div>

            <form onSubmit={handleAddTorrent}>
              {addError && (
                <div className="form-error-banner" role="alert">
                  <span>{addError}</span>

                  <button
                    type="button"
                    aria-label="Dismiss add torrent error"
                    onClick={() => setAddError('')}
                  >
                    Dismiss
                  </button>
                </div>
              )}

              <label>
                Torrent file path

                <div className="path-picker-row">
                  <input
                    autoFocus
                    value={torrentPath}
                    onChange={e => setTorrentPath(e.target.value)}
                    placeholder="C:\Downloads\example.torrent"
                    required
                  />

                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleBrowseTorrent}
                  >
                    Browse
                  </button>
                </div>
              </label>

              <label>
                Download destination

                <div className="path-picker-row">
                  <input
                    value={savePath}
                    onChange={e => setSavePath(e.target.value)}
                    placeholder="D:\Downloads"
                    required
                  />

                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleBrowseDownloadDirectory}
                  >
                    Browse
                  </button>
                </div>
              </label>

              <p className="form-note">
                Enter the full paths accessible to the backend machine or use
                Browse to select them with the desktop file and folder pickers.
              </p>

              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    setAddError('')
                    setShowAdd(false)
                  }}
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  className="primary-button"
                  disabled={adding}
                >
                  {adding ? 'Adding...' : 'Add Torrent'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* TORRENT DETAILS */}
      {showDetails && liveSelectedTorrent && (
        <div
          className="modal-overlay"
          onMouseDown={e => {
            if (e.target === e.currentTarget) {
              setShowDetails(false)
            }
          }}
        >
          <div className="modal details-modal">
            <div className="modal-header">
              <div>
                <span className="eyebrow">TORRENT DETAILS</span>
                <h3>General</h3>
              </div>

              <button
                className="close-button"
                onClick={() => setShowDetails(false)}
              >
                ×
              </button>
            </div>

            <div className="details-name">
              {liveSelectedTorrent.name}
            </div>

            <div className="detail-row">
              <span>Application ID</span>
              <code>{liveSelectedTorrent.id}</code>
            </div>

            <div className="detail-row">
              <span>Engine ID</span>
              <code>
                {liveSelectedTorrent.engine_id ?? 'Not assigned'}
              </code>
            </div>

            <div className="detail-row">
              <span>Desired state</span>
              <span>{liveSelectedTorrent.desired_state}</span>
            </div>

            <div className="detail-row">
              <span>Save location</span>
              <span>{liveSelectedTorrent.save_path}</span>
            </div>

            <div className="detail-row">
              <span>Info hash v1</span>
              <code>
                {liveSelectedTorrent.info_hash_v1 ?? 'Unavailable'}
              </code>
            </div>

            <div className="detail-row">
              <span>Info hash v2</span>
              <code>
                {liveSelectedTorrent.info_hash_v2 ?? 'Unavailable'}
              </code>
            </div>

            <div className="detail-row">
              <span>Created</span>
              <span>
                {new Date(liveSelectedTorrent.created_at).toLocaleString()}
              </span>
            </div>

            <div className="details-section_heading">
              {statisticsStale ? 'Last Known Statistics' : 'Live Statistics'}
            </div>

            <div className="detail-row">
              <span>Engine status</span>
              <span
                className={`status-pill ${getTorrentDisplayStatus(liveSelectedTorrent).className}`}
              >
                <span className="status-dot" />
                {getTorrentDisplayStatus(liveSelectedTorrent).label}
              </span>
            </div>

            {getTorrentErrorMessage(liveSelectedTorrent) && (
              <div className="detail-row torrent-error-detail">
                <span>Torrent error</span>
                <span>{getTorrentErrorMessage(liveSelectedTorrent)}</span>
              </div>
            )}

            <div className="detail-row">
              <span>Progress</span>
              <span>
                {liveSelectedTorrent.engineStatus?.checking
                  ? 'Checking files…'
                  : liveSelectedTorrent.engineStatus
                    ? formatProgress(liveSelectedTorrent.engineStatus.progress)
                    : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Downloaded</span>
              <span>
                {liveSelectedTorrent.engineStatus
                  ? formatBytes(liveSelectedTorrent.engineStatus.totalWantedDone)
                  : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Total size</span>
              <span>{formatBytes(liveSelectedTorrent.total_size)}</span>
            </div>

            <div className="detail-row">
              <span>Download speed</span>
              <span className="download-speed">
                {liveSelectedTorrent.engineStatus
                  ? formatSpeed(liveSelectedTorrent.engineStatus.downloadRate)
                  : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Upload speed</span>
              <span className="upload-speed">
                {liveSelectedTorrent.engineStatus
                  ? formatSpeed(liveSelectedTorrent.engineStatus.uploadRate)
                  : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Connected peers</span>
              <span>
                {liveSelectedTorrent.engineStatus?.connectedPeers ?? '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Connected seeds</span>
              <span>
                {liveSelectedTorrent.engineStatus?.connectedSeeds ?? '—'}
              </span>
            </div>

            <div className="modal-actions">
              <button
                className="secondary-button"
                onClick={() => setShowDetails(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}

export default App
