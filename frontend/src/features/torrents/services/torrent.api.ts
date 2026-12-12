
import apiClient from '../../../services/api/client'

import type {
  AddTorrentRequest,
  ApiResponse,
  DeleteTorrentResponse,
  TorrentWithStatistics,
  TorrentDetails,
  Torrent,
} from '../types/torrent.types'

export async function getTorrents(): Promise<TorrentWithStatistics[]> {
  const response = await apiClient.get<ApiResponse<TorrentWithStatistics[]>>(
    '/torrents',
  )

  return response.data.data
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
): Promise<DeleteTorrentResponse> {
  const response = await apiClient.delete<DeleteTorrentResponse>(
    `/torrents/${id}`,
  )

  return response.data
}
