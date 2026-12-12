import type { TorrentWithStatistics } from "../types/torrent.types";

export interface TorrentDisplayStatus {
    label: string
    className: string
}

export function getTorrentDisplayStatus(
    torrent: TorrentWithStatistics,
): TorrentDisplayStatus {
    const status = torrent.engineStatus

    if (!status) {
        return {
            label: "Unavailable",
            className: "status-unavailable"
        }
    }

    if (status.paused) {
        return {
            label: "Paused",
            className: "status-paused"
        }
    }

    const state = status.state.trim().toLowerCase().replace(/[\s-]+/g, '_')

    switch (state) {
        case 'downloading':
            return {
                label: 'Downloading',
                className: 'status-downloading'
            }

        case 'seeding':
            return {
                label: 'Seeding',
                className: 'status-seeding',
            }

        case 'finished':
            return {
                label: 'Finished',
                className: 'status-finished',
            }

        case 'checking_files':
        case 'checking_resume_data':
        case 'checking':
            return {
                label: 'Checking',
                className: 'status-checking',
            }

        case 'downloading_metadata':
            return {
                label: 'Fetching metadata',
                className: 'status-metadata',
            }

        case 'allocating':
            return {
                label: 'Allocating',
                className: 'status-checking',
            }

        case 'queued':
        case 'queued_for_checking':
            return {
                label: 'Queued',
                className: 'status-queued',
            }

        case 'error':
            return {
                label: 'Error',
                className: 'status-error',
            }

        default:
            return {
                label: status.state || 'Unknown',
                className: 'status-unavailable',
            }
    }
}