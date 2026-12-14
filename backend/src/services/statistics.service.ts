
import * as torrentRepository from "../repositories/torrent.repository.js";
import { sendEngineRequest } from "../engine/engine.client.js";
import type { TorrentRecord } from "../repositories/torrent.repository.js";

export interface EngineTorrentStatus {
    torrentId: number;
    name: string;
    state: string;
    paused: boolean;
    progress: number;
    downloaded: number;
    total: number;
    downloadRate: number;
    uploadRate: number;
    connectedPeers: number;
    connectedSeeds: number;
    totalWanted: number;
    totalWantedDone: number;
}

export interface TorrentWithStatistics extends TorrentRecord {
    engineStatus: EngineTorrentStatus | null;
}

function validateEngineStatus(
    response: unknown
): EngineTorrentStatus {
    if (
        typeof response !== "object" ||
        response === null
    ) {
        throw new Error("Invalid engine statistics response");
    }

    const data = response as Record<string, unknown>;

    const numericFields = [
        "torrentId",
        "progress",
        "downloaded",
        "total",
        "downloadRate",
        "uploadRate",
        "connectedPeers",
        "connectedSeeds",
        "totalWanted",
        "totalWantedDone"
    ];

    for (const field of numericFields) {
        if (
            typeof data[field] !== "number" ||
            !Number.isFinite(data[field])
        ) {
            throw new Error(`Invalid engine statistics field: ${field}`);
        }
    }

    if (
        typeof data.name !== "string" ||
        typeof data.state !== "string" ||
        typeof data.paused !== "boolean"
    ) {
        throw new Error("Invalid engine statistics metadata");
    }

    if (
        (data.progress as number) < 0 ||
        (data.progress as number) > 1 ||
        numericFields.some(
            field =>
                field !== "progress" &&
                (data[field] as number) < 0
        )
    ) {
        throw new Error("Engine statistics contain invalid values");
    }

    return data as unknown as EngineTorrentStatus;
}

async function getTorrentStatistics(
    torrent: TorrentRecord
): Promise<TorrentWithStatistics> {
    if (torrent.engine_id === null) {
        return {
            ...torrent,
            engineStatus: null
        };
    }

    const response = await sendEngineRequest(
        "get_torrent_status",
        {
            torrentId: torrent.engine_id
        }
    );

    const engineStatus = validateEngineStatus(response);

    return {
        ...torrent,
        engineStatus
    };
}

// Retrieve persistent records and their current engine statistics.
export async function getAllTorrentStatistics():
    Promise<TorrentWithStatistics[]> {

    const torrents = torrentRepository.findAll();

    return Promise.all(
        torrents.map(async torrent => {
            try {
                return await getTorrentStatistics(torrent);
            } catch (error) {
                console.error(
                    `Failed to retrieve statistics for torrent ${torrent.id}:`,
                    error
                );

                return {
                    ...torrent,
                    engineStatus: null
                };
            }
        })
    );
}
