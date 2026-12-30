
import apiClient from '../../../services/api/client'
import {
  isValidStatisticsVersion,
  normalizeInstanceId,
} from '../utils/snapshot.ordering'

import type {
  AddTorrentRequest,
  ApiResponse,
  DeleteTorrentResponse,
  TorrentWithStatistics,
  TorrentDetails,
  Torrent,
} from '../types/torrent.types'

export interface TorrentSnapshot {
  torrents: TorrentWithStatistics[]
  version: number
  instanceId: string | null
}

export async function getTorrents(): Promise<TorrentSnapshot> {
  const response = await apiClient.get<ApiResponse<TorrentWithStatistics[]>>(
    '/torrents',
  )

  if (!Array.isArray(response.data.data)) {
    throw new Error('Invalid torrent snapshot payload')
  }

  if (!isValidStatisticsVersion(response.data.version)) {
    throw new Error('Invalid torrent snapshot version')
  }

  return {
    torrents: response.data.data,
    version: response.data.version,
    instanceId: normalizeInstanceId(response.data.instanceId),
  }
}

export async function getTorrentById(
  id: string,
): Promise<TorrentDetails> {
  const response = await apiClient.get<ApiResponse<TorrentDetails>>(
    `/torrents/${id}`,
  )

  return response.data.data
}

export async function addTorrent(
  payload: AddTorrentRequest,
): Promise<Torrent> {
  const response = await apiClient.post<ApiResponse<Torrent>>(
    '/torrents',
    payload,
  )

  return response.data.data
}

export async function pauseTorrent(id: string): Promise<Torrent> {
  const response = await apiClient.post<ApiResponse<Torrent>>(
    `/torrents/${id}/pause`,
  )

  return response.data.data
}

export async function resumeTorrent(id: string): Promise<Torrent> {
  const response = await apiClient.post<ApiResponse<Torrent>>(
    `/torrents/${id}/resume`,
  )

  return response.data.data
}

export async function removeTorrent(
  id: string,
  deleteDownloadedFiles = false,
): Promise<DeleteTorrentResponse> {
  const response = await apiClient.delete<DeleteTorrentResponse>(
    `/torrents/${id}`,
    { data: { deleteDownloadedFiles } },
  )

  return response.data
}
