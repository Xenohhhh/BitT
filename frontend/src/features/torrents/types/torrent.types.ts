
export type TorrentDesiredState = 'paused' | 'active'

export interface EngineTorrentStatus {
  torrentId: number
  name: string
  state: string
  paused: boolean
  checking: boolean
  progress: number
  downloaded: number
  // Engine's requestable/download counter; not authoritative torrent size.
  total: number
  downloadRate: number
  uploadRate: number
  connectedPeers: number
  connectedSeeds: number
  totalWanted: number
  totalWantedDone: number
  uploadMode?: boolean
  errorFile?: number
  error?: {
    kind: 'storage' | 'torrent'
    code: number
    category: string
    message: string
    file: string
    operation: number
    diskFull: boolean
  } | null
}

export interface Torrent {
  id: string
  engine_id: number | null
  name: string
  torrent_path: string
  save_path: string
  // Exact decimal bytes from torrent_info::total_size(); null for legacy or
  // unavailable metadata until it can be inspected.
  total_size: string | null
  info_hash_v1: string | null
  info_hash_v2: string | null
  desired_state: TorrentDesiredState
  created_at: string
  updated_at: string
}

export interface TorrentWithStatistics extends Torrent {
  engineStatus: EngineTorrentStatus | null
}

export interface TorrentDetails extends TorrentWithStatistics {}

export interface AddTorrentRequest {
  torrentPath: string
  savePath: string
}

export interface ApiResponse<T> {
  success: boolean
  message?: string
  count?: number
  instanceId?: string
  version?: number
  data: T
}

export interface DeleteTorrentResponse {
  success: boolean
  message: string
}
