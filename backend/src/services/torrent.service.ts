
import { randomUUID } from "node:crypto";

import * as torrentRepository from "../repositories/torrent.repository.js";

import {
    sendEngineRequest
} from "../engine/engine.client.js";

import type {
    TorrentRecord
} from "../repositories/torrent.repository.js";

import {
    normalizeEngineTorrentStatus
} from "./statistics.service.js";
import {
    inspectTorrentMetadata,
    ensureTorrentTotalSize
} from "./torrent-metadata.service.js";

import { db } from "../database/connection.js";
import {
    abandonOwnedTorrentStorage,
    createOwnedTorrentStorage,
    deleteOwnedTorrentFiles,
    serializeOwnedManifest
} from "./owned-torrent-storage.service.js";

// Application-level error with an HTTP-compatible status code.
export class TorrentServiceError extends Error {
    constructor(
        message: string,
        public readonly statusCode: number
    ) {
        super(message);
        this.name = "TorrentServiceError";
    }
}

interface AddTorrentInput {
    torrentPath: string;
    savePath: string;
}

interface EngineAddResult {
    success: boolean;
    torrentId: number;
    name: string;
    added: boolean;
    alreadyExists: boolean;
}

function isObject(
    value: unknown
): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function validatePath(
    value: unknown,
    fieldName: string
): string {
    if (
        typeof value !== "string" ||
        value.trim().length === 0
    ) {
        throw new TorrentServiceError(
            `${fieldName} must be a non-empty string`,
            400
        );
    }

    return value.trim();
}

function validateEngineAddResult(
    response: unknown
): EngineAddResult {
    if (!isObject(response)) {
        throw new Error("Invalid engine response");
    }

    const {
        success,
        torrentId,
        name,
        added,
        alreadyExists
    } = response;

    if (
        success !== true ||
        typeof torrentId !== "number" ||
        !Number.isInteger(torrentId) ||
        torrentId < 0 ||
        torrentId > 0xFFFFFFFF ||
        typeof name !== "string" ||
        name.length === 0 ||
        typeof added !== "boolean" ||
        typeof alreadyExists !== "boolean" ||
        added === alreadyExists
    ) {
        throw new Error("Invalid add_torrent response");
    }

    return {
        success,
        torrentId,
        name,
        added,
        alreadyExists
    };
}

// Add a torrent to the application and C++ engine.
export async function addTorrent(
    input: AddTorrentInput
): Promise<TorrentRecord> {
    if (!isObject(input)) {
        throw new TorrentServiceError(
            "Invalid request body",
            400
        );
    }

    const torrentPath = validatePath(
        input.torrentPath,
        "torrentPath"
    );

    const savePath = validatePath(
        input.savePath,
        "savePath"
    );

    // Inspect the torrent before adding it to the engine.
    const inspectionResult = await inspectTorrentMetadata(torrentPath);

    const infoHashV1 =
        inspectionResult.metadata.infoHashes.v1 ?? null;

    const infoHashV2 =
        inspectionResult.metadata.infoHashes.v2 ?? null;

    // First layer of duplicate protection: SQLite.
    const existingTorrent = torrentRepository.findByInfoHashes(
        infoHashV1,
        infoHashV2
    );

    if (existingTorrent) {
        throw new TorrentServiceError(
            "This torrent has already been added",
            409
        );
    }

    const ownedManifest = serializeOwnedManifest(inspectionResult.metadata.files);
    const ownedStorage = await createOwnedTorrentStorage(savePath, ownedManifest);
    let engineResult: EngineAddResult;

    try {
        const response = await sendEngineRequest("add_torrent", {
            torrentPath,
            savePath: ownedStorage.savePath
        });
        engineResult = validateEngineAddResult(response);
    } catch (error) {
        await abandonOwnedTorrentStorage(ownedStorage.savePath, ownedStorage.ownerToken)
            .catch((cleanupError) => console.error("Failed to clean up unused torrent storage:", cleanupError));
        throw error;
    }

    // The engine found an existing torrent.
    // Do not create another SQLite record or remove its engine handle.
    if (engineResult.alreadyExists) {
        await abandonOwnedTorrentStorage(ownedStorage.savePath, ownedStorage.ownerToken);
        throw new TorrentServiceError(
            "This torrent already exists in the engine",
            409
        );
    }

    // At this point, the engine has confirmed a new addition.
    const applicationId = randomUUID();

    try {
        // Persist the torrent and its info hashes in SQLite.
        return torrentRepository.create({
            id: applicationId,
            engine_id: engineResult.torrentId,
            name: engineResult.name,
            torrent_path: torrentPath,
            save_path: ownedStorage.savePath,
            total_size: inspectionResult.metadata.totalSize,
            owned_files_manifest: ownedStorage.manifest,
            storage_owner_token: ownedStorage.ownerToken,
            info_hash_v1: infoHashV1,
            info_hash_v2: infoHashV2
        });
    } catch (databaseError) {
        // Compensate only when this request actually created
        // a new engine torrent.
        if (engineResult.added) {
            try {
                await sendEngineRequest(
                    "remove_torrent",
                    {
                        torrentId: engineResult.torrentId
                    }
                );
            } catch (cleanupError) {
                console.error(
                    "Failed to compensate after database failure:",
                    cleanupError
                );
            }
        }

        await abandonOwnedTorrentStorage(ownedStorage.savePath, ownedStorage.ownerToken)
            .catch((cleanupError) => console.error("Failed to clean up torrent storage after database failure:", cleanupError));

        throw databaseError;
    }
}

// Retrieve all application torrent records.
export function getAllTorrents(): TorrentRecord[] {
    return torrentRepository.findAll();
}

// Retrieve one torrent and its current engine status.
export async function getTorrent(id: string) {
    const foundTorrent = torrentRepository.findById(id);

    if (!foundTorrent) {
        throw new TorrentServiceError("Torrent not found", 404);
    }

    const torrent = await ensureTorrentTotalSize(foundTorrent);

    const engineStatusResponse = await sendEngineRequest(
        "get_torrent_status",
        {
            torrentId: torrent.engine_id
        }
    );

    const engineStatus = normalizeEngineTorrentStatus(
        engineStatusResponse
    );

    return {
        ...torrent,
        engineStatus
    };
}

// Pause a torrent.
export async function pauseTorrent(
    id: string
): Promise<TorrentRecord> {
    const torrent = torrentRepository.findById(id);

    if (!torrent) {
        throw new TorrentServiceError("Torrent not found", 404);
    }

    await sendEngineRequest("pause_torrent", {
        torrentId: torrent.engine_id
    });

    const updated = torrentRepository.updateDesiredState(id, "paused");

    if (!updated) {
        throw new TorrentServiceError(
            "Failed to update torrent state",
            500
        );
    }

    const updatedTorrent = torrentRepository.findById(id);

    if (!updatedTorrent) {
        throw new TorrentServiceError(
            "Torrent record not found after update",
            500
        );
    }

    return updatedTorrent;
}

export async function resumeTorrent(
    id: string
): Promise<TorrentRecord> {
    const torrent = torrentRepository.findById(id);

    if (!torrent) {
        throw new TorrentServiceError("Torrent not found", 404);
    }

    await sendEngineRequest("resume_torrent", {
        torrentId: torrent.engine_id
    });

    const updated = torrentRepository.updateDesiredState(id, "active");

    if (!updated) {
        throw new TorrentServiceError(
            "Failed to update torrent state",
            500
        );
    }

    const updatedTorrent = torrentRepository.findById(id);

    if (!updatedTorrent) {
        throw new TorrentServiceError(
            "Torrent record not found after update",
            500
        );
    }

    return updatedTorrent;
}

// Remove a torrent, optionally deleting files with verified BitT ownership.
export async function removeTorrent(
    id: string,
    deleteDownloadedFiles = false
): Promise<void> {
    const torrent = torrentRepository.findById(id);

    if (!torrent) {
        throw new TorrentServiceError(
            "Torrent not found",
            404
        );
    }

    if (deleteDownloadedFiles && (!torrent.storage_owner_token || !torrent.owned_files_manifest)) {
        throw new TorrentServiceError(
            "Downloaded-file ownership cannot be proven for this torrent. Remove it without deleting files.",
            409
        );
    }

    await sendEngineRequest(
        "remove_torrent",
        {
            torrentId: torrent.engine_id
        }
    );

    if (deleteDownloadedFiles) {
        try {
            await deleteOwnedTorrentFiles(
                torrent.save_path,
                torrent.storage_owner_token!,
                torrent.owned_files_manifest!
            );
        } catch (deletionError) {
            try {
                const addResponse = await sendEngineRequest("add_torrent", {
                    torrentPath: torrent.torrent_path,
                    savePath: torrent.save_path
                });
                const restored = validateEngineAddResult(addResponse);
                torrentRepository.updateEngineId(id, restored.torrentId);
                if (torrent.desired_state === "active") {
                    await sendEngineRequest("resume_torrent", { torrentId: restored.torrentId });
                }
            } catch (restoreError) {
                torrentRepository.clearEngineId(id);
                console.error("Failed to restore torrent after file-deletion failure:", restoreError);
            }
            throw new TorrentServiceError(
                deletionError instanceof Error ? deletionError.message : "Failed to delete owned torrent files",
                500
            );
        }
    }

    const deleted = torrentRepository.deleteById(id);

    if (!deleted) {
        torrentRepository.clearEngineId(id);
        throw new Error(
            "Torrent was removed from engine but database deletion failed"
        );
    }
}

export function clearEngineId(id: string): boolean {
    const statement = db.prepare(`
        UPDATE torrents
        SET engine_id = NULL
        WHERE id = ?
    `);

    const result = statement.run(id);

    return result.changes > 0;
}
