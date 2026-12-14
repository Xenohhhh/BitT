
export type TorrentDesiredState = 'paused' | 'active'

export interface EngineTorrentStatus {
  torrentId: number
  name: string
  state: string
  paused: boolean
  progress: number
  downloaded: number
  total: number
  downloadRate: number
  uploadRate: number
  connectedPeers: number
  connectedSeeds: number
  totalWanted: number
  totalWantedDone: number
}

export interface Torrent {
  id: string
  engine_id: number | null
  name: string
  torrent_path: string
  save_path: string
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
  data: T
}

export interface DeleteTorrentResponse {
  success: boolean
  message: string
}
