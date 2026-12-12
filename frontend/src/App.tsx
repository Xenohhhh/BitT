import './App.css'
import { useEffect, useMemo, useState, useCallback } from 'react'
import {
  formatBytes,
  formatSpeed,
  formatProgress,
} from './features/torrents/utils/torrent.formatters'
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
} from './features/torrents/utils/torrent.status'

import { useTorrentEvents } from './features/torrents/hooks/useTorrentEvents'

type Filter = 'all' | 'active' | 'paused'

function App() {
  const [torrents, setTorrents] = useState<TorrentWithStatistics[]>([])
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const [showAdd, setShowAdd] = useState(false)
  const [torrentPath, setTorrentPath] = useState('')
  const [savePath, setSavePath] = useState('')
  const [adding, setAdding] = useState(false)

  const [selectedTorrent, setSelectedTorrent] =
    useState<TorrentDetails | null>(null)
  const [showDetails, setShowDetails] = useState(false)

  const liveSelectedTorrent = useMemo(() => {
    if (!selectedTorrent) {
      return null
    }

    return torrents.find(
      torrent => torrent.id === selectedTorrent.id,
    ) ?? null
  }, [torrents, selectedTorrent])

  // Handle incoming SSE updates.
  const handleTorrentUpdate = useCallback(
    (updatedTorrents: TorrentWithStatistics[]) => {
      setTorrents(updatedTorrents)
      setLoading(false)

      setError(previous =>
        previous === 'Unable to connect to the BitT backend.'
          ? ''
          : previous,
      )
    },
    [],
  )

  // Establish the SSE connection.
  const { connectionState, lastUpdatedAt } = useTorrentEvents({
    onUpdate: handleTorrentUpdate,
  })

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

  // Load initial torrent data.
  async function loadTorrents() {
    try {
      const data = await getTorrents()

      setTorrents(data)
      setError('')
    } catch {
      setError('Unable to connect to the BitT backend.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false

    getTorrents()
      .then(data => {
        if (!cancelled) {
          setTorrents(data)
          setError('')
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError('Unable to connect to the BitT backend.')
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

    try {
      setAdding(true)

      await addTorrent({
        torrentPath: torrentPath.trim(),
        savePath: savePath.trim(),
      })

      setTorrentPath('')
      setSavePath('')
      setShowAdd(false)

      await loadTorrents()
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to add torrent.',
      )
    } finally {
      setAdding(false)
    }
  }

  // Pause or resume torrent.
  async function handleToggle(torrent: TorrentWithStatistics) {
    try {
      setBusyId(torrent.id)

      if (torrent.desired_state === 'active') {
        await pauseTorrent(torrent.id)
      } else {
        await resumeTorrent(torrent.id)
      }

      await loadTorrents()
    } catch {
      setError(`Failed to update ${torrent.name}.`)
    } finally {
      setBusyId(null)
    }
  }

  // Remove torrent.
  async function handleRemove(torrent: TorrentWithStatistics) {
    const confirmed = window.confirm(
      `Remove "${torrent.name}" from BitT?\n\nDownloaded files will not be deleted.`,
    )

    if (!confirmed) return

    try {
      setBusyId(torrent.id)

      await removeTorrent(torrent.id)
      await loadTorrents()
    } catch {
      setError(`Failed to remove ${torrent.name}.`)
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
            <span
              className={`status-dot ${connectionClass}`}
            />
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
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search torrents..."
              />

              <kbd>Ctrl K</kbd>
            </div>

            <button
              className="primary-button"
              onClick={() => setShowAdd(true)}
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
                            onClick={() => setShowAdd(true)}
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
                        <span
                          className={`status-pill ${getTorrentDisplayStatus(torrent).className
                            }`}
                        >
                          <span className="status-dot" />

                          {getTorrentDisplayStatus(torrent).label}
                        </span>
                      </td>

                      {/* PROGRESS */}
                      <td>
                        {torrent.engineStatus ? (
                          <div className="torrent-progress">
                            <div className="progress-label">
                              {formatProgress(torrent.engineStatus.progress)}
                            </div>

                            <div className="progress-track">
                              <div
                                className="progress-fill"
                                style={{
                                  width: formatProgress(
                                    torrent.engineStatus.progress,
                                  ),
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

                      {/* DOWNLOAD SPEED */}
                      <td className="metric-value download-speed">
                        {torrent.engineStatus
                          ? formatSpeed(torrent.engineStatus.downloadRate)
                          : '—'}
                      </td>

                      {/* UPLOAD SPEED */}
                      <td className="metric-value upload-speed">
                        {torrent.engineStatus
                          ? formatSpeed(torrent.engineStatus.uploadRate)
                          : '—'}
                      </td>

                      {/* TOTAL SIZE */}
                      <td className="metric-value">
                        {torrent.engineStatus
                          ? formatBytes(torrent.engineStatus.total)
                          : '—'}
                      </td>

                      {/* CONNECTED PEERS */}
                      <td className="metric-value peer-count">
                        {torrent.engineStatus?.connectedPeers ?? '—'}
                      </td>

                      {/* CONNECTED SEEDS */}
                      <td className="metric-value seed-count">
                        {torrent.engineStatus?.connectedSeeds ?? '—'}
                      </td>

                      <td>
                        <div className="row-actions">
                          <button
                            disabled={busyId === torrent.id}
                            title={
                              torrent.desired_state === 'active'
                                ? 'Pause'
                                : 'Resume'
                            }
                            onClick={() => void handleToggle(torrent)}
                          >
                            {busyId === torrent.id
                              ? '…'
                              : torrent.desired_state === 'active'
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
                            title="Remove"
                            onClick={() => void handleRemove(torrent)}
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
            <span
              className={`status-dot ${connectionClass}`}
            />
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
                onClick={() => setShowAdd(false)}
              >
                ×
              </button>
            </div>

            <form onSubmit={handleAddTorrent}>
              <label>
                Torrent file path

                <input
                  autoFocus
                  value={torrentPath}
                  onChange={e => setTorrentPath(e.target.value)}
                  placeholder="C:\Downloads\example.torrent"
                  required
                />
              </label>

              <label>
                Download destination

                <input
                  value={savePath}
                  onChange={e => setSavePath(e.target.value)}
                  placeholder="D:\Downloads"
                  required
                />
              </label>

              <p className="form-note">
                Enter the full paths accessible to the backend machine.
                Magnet links and native file selection will be added
                with the desktop integration.
              </p>

              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setShowAdd(false)}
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

            <div className="details-section-heading">
              {statisticsStale ? 'Last Known Statistics' : 'Live Statistics'}
            </div>

            <div className="detail-row">
              <span>Engine status</span>
              <span
                className={`status-pill ${getTorrentDisplayStatus(liveSelectedTorrent).className
                  }`}
              >
                <span className="status-dot" />
                {getTorrentDisplayStatus(liveSelectedTorrent).label}
              </span>
            </div>

            <div className="detail-row">
              <span>Progress</span>
              <span>
                {liveSelectedTorrent.engineStatus
                  ? formatProgress(
                    liveSelectedTorrent.engineStatus.progress,
                  )
                  : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Downloaded</span>
              <span>
                {liveSelectedTorrent.engineStatus
                  ? formatBytes(
                    liveSelectedTorrent.engineStatus.totalWantedDone,
                  )
                  : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Total size</span>
              <span>
                {liveSelectedTorrent.engineStatus
                  ? formatBytes(
                    liveSelectedTorrent.engineStatus.total,
                  )
                  : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Download speed</span>
              <span className="download-speed">
                {liveSelectedTorrent.engineStatus
                  ? formatSpeed(
                    liveSelectedTorrent.engineStatus.downloadRate,
                  )
                  : '—'}
              </span>
            </div>

            <div className="detail-row">
              <span>Upload speed</span>
              <span className="upload-speed">
                {liveSelectedTorrent.engineStatus
                  ? formatSpeed(
                    liveSelectedTorrent.engineStatus.uploadRate,
                  )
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
