
import { useEffect, useMemo, useState } from 'react'
import {
  addTorrent,
  getTorrents,
  pauseTorrent,
  resumeTorrent,
  removeTorrent,
  getTorrentById,
} from './features/torrents/services/torrent.api'
import type {
  Torrent,
  TorrentDetails,
} from './features/torrents/types/torrent.types'

type Filter = 'all' | 'active' | 'paused'

function App() {
  const [torrents, setTorrents] = useState<Torrent[]>([])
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


  const counts = useMemo(() => ({
    all: torrents.length,
    active: torrents.filter(t => t.desired_state === 'active').length,
    paused: torrents.filter(t => t.desired_state === 'paused').length,
  }), [torrents])

  const filteredTorrents = useMemo(() => {
    return torrents.filter(torrent => {
      const matchesFilter =
        filter === 'all' || torrent.desired_state === filter

      const matchesSearch =
        torrent.name.toLowerCase().includes(search.toLowerCase())

      return matchesFilter && matchesSearch
    })
  }, [torrents, filter, search])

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
        err instanceof Error ? err.message : 'Failed to add torrent.',
      )
    } finally {
      setAdding(false)
    }
  }

  async function handleToggle(torrent: Torrent) {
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

  async function handleRemove(torrent: Torrent) {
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

  async function handleDetails(id: string) {
    try {
      const details = await getTorrentById(id)
      setSelectedTorrent(details)
      setShowDetails(true)
    } catch {
      setError('Unable to retrieve torrent details.')
    }
  }

  const navItems: { id: Filter; label: string; icon: string }[] = [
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
              <span className="nav-count">{counts[item.id]}</span>
            </button>
          ))}
        </div>

        <div className="sidebar-bottom">
          <div className="engine-status">
            <span className="status-dot online" />
            <span>Engine Online</span>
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
            <button onClick={() => setError('')}>Dismiss</button>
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
                  <th className="actions-column">ACTIONS</th>
                </tr>
              </thead>

              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={7} className="table-message">
                      Loading torrents...
                    </td>
                  </tr>
                ) : filteredTorrents.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="table-message">
                      <div className="empty-state">
                        <div className="empty-icon">⇩</div>
                        <h3>
                          {search
                            ? 'No matching torrents'
                            : 'Your library is empty'}
                        </h3>
                        <p>
                          {search
                            ? 'Try a different search term.'
                            : 'Add a torrent to get started with BitT.'}
                        </p>
                        {!search && (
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
                          className={`status-pill ${torrent.desired_state === 'active'
                            ? 'status-active'
                            : 'status-paused'
                            }`}
                        >
                          <span className="status-dot" />
                          {torrent.desired_state === 'active'
                            ? 'Active'
                            : 'Paused'}
                        </span>
                      </td>

                      <td>
                        <span className="unavailable">—</span>
                        <small className="metric-note">Not available yet</small>
                      </td>

                      <td className="metric-value">—</td>
                      <td className="metric-value">—</td>
                      <td className="metric-value">—</td>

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
            <span className="status-dot online" />
            <span>Engine connected</span>
          </div>

          <div className="bottom-item">
            <span className="muted">Transfers</span>
            <strong>Awaiting live statistics</strong>
          </div>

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
            if (e.target === e.currentTarget) setShowAdd(false)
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
      {showDetails && selectedTorrent && (
        <div className="modal-overlay" onMouseDown={e => {
          if (e.target === e.currentTarget) setShowDetails(false)
        }}>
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
              {selectedTorrent.name}
            </div>

            <div className="detail-row">
              <span>Application ID</span>
              <code>{selectedTorrent.id}</code>
            </div>
            <div className="detail-row">
              <span>Engine ID</span>
              <code>{selectedTorrent.engine_id ?? 'Not assigned'}</code>
            </div>
            <div className="detail-row">
              <span>Desired state</span>
              <span>{selectedTorrent.desired_state}</span>
            </div>
            <div className="detail-row">
              <span>Save location</span>
              <span>{selectedTorrent.save_path}</span>
            </div>
            <div className="detail-row">
              <span>Info hash v1</span>
              <code>{selectedTorrent.info_hash_v1 ?? 'Unavailable'}</code>
            </div>
            <div className="detail-row">
              <span>Info hash v2</span>
              <code>{selectedTorrent.info_hash_v2 ?? 'Unavailable'}</code>
            </div>
            <div className="detail-row">
              <span>Created</span>
              <span>{new Date(selectedTorrent.created_at).toLocaleString()}</span>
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
