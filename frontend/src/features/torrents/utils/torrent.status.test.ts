import { describe, expect, it } from 'vitest'
import type { TorrentWithStatistics, EngineTorrentStatus } from '../types/torrent.types'
import { getTorrentDisplayStatus } from './torrent.status'

const defaultEngineStatus: EngineTorrentStatus = {
  torrentId: 1,
  name: 'Test torrent',
  state: 'downloading',
  paused: false,
  checking: false,
  progress: 0.5,
  downloaded: 512,
  total: 1024,
  downloadRate: 100,
  uploadRate: 10,
  connectedPeers: 3,
  connectedSeeds: 2,
  totalWanted: 1024,
  totalWantedDone: 512,
}

function torrent(status: EngineTorrentStatus | null): TorrentWithStatistics {
  return {
    id: 'persistent-uuid',
    engine_id: 1,
    name: 'Test torrent',
    torrent_path: 'test.torrent',
    save_path: 'downloads',
    total_size: '1024',
    info_hash_v1: null,
    info_hash_v2: null,
    desired_state: 'active',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    engineStatus: status,
  }
}

function display(state: string, paused = false) {
  return getTorrentDisplayStatus(torrent({ ...defaultEngineStatus, state, paused }))
}

describe('getTorrentDisplayStatus', () => {
  it('labels missing engine statistics as unavailable', () => {
    expect(getTorrentDisplayStatus(torrent(null))).toEqual({
      label: 'Unavailable',
      className: 'status-unavailable',
    })
  })

  it('prioritizes actual engine pause state over activity', () => {
    expect(display('downloading', true)).toEqual({
      label: 'Paused',
      className: 'status-paused',
    })
  })

  it.each([
    ['downloading', 'Downloading', 'status-downloading'],
    ['seeding', 'Seeding', 'status-seeding'],
    ['finished', 'Finished', 'status-finished'],
    ['checking_files', 'Checking', 'status-checking'],
    ['checking_resume_data', 'Checking', 'status-checking'],
    ['checking', 'Checking', 'status-checking'],
    ['downloading_metadata', 'Fetching metadata', 'status-metadata'],
    ['allocating', 'Allocating', 'status-checking'],
    ['queued', 'Queued', 'status-queued'],
    ['queued_for_checking', 'Queued', 'status-queued'],
    ['error', 'Error', 'status-error'],
  ])('maps %s to the expected presentation', (state, label, className) => {
    expect(display(state)).toEqual({ label, className })
  })

  it('normalizes capitalization, whitespace, and hyphen separators', () => {
    expect(display(' Checking Files ')).toEqual({
      label: 'Checking',
      className: 'status-checking',
    })
    expect(display('DOWNLOADING-METADATA').label).toBe('Fetching metadata')
  })

  it('preserves unknown engine states for diagnosis', () => {
    expect(display('super_new_state')).toEqual({
      label: 'super_new_state',
      className: 'status-unavailable',
    })
  })

  it('uses Unknown for an empty state string', () => {
    expect(display('')).toEqual({
      label: 'Unknown',
      className: 'status-unavailable',
    })
  })
})
