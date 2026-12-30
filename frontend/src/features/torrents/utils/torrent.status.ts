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

    if (status.error) {
        return {
            label: status.error.diskFull
                ? 'Disk full'
                : status.error.kind === 'storage'
                    ? 'Storage error'
                    : 'Torrent error',
            className: 'status-error'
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

export function getTorrentErrorMessage(
    torrent: TorrentWithStatistics,
): string | null {
    const error = torrent.engineStatus?.error
    if (!error) return null
    return error.file
        ? `${error.message} (${error.file})`
        : error.message
}

export function shouldResumeTorrent(
    torrent: TorrentWithStatistics,
): boolean {
    // A storage error can put libtorrent in upload mode without setting its
    // paused flag. Keep desired state active, but offer explicit resume after
    // the user frees space.
    return torrent.desired_state !== 'active' || Boolean(torrent.engineStatus?.error)
}
