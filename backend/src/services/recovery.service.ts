
import {
  findAll,
  clearEngineIds,
  updateEngineId,
  clearEngineId,
  type TorrentRecord
} from "../repositories/torrent.repository.js";

import { sendEngineRequest } from "../engine/engine.client.js";

interface EngineAddResult {
  torrentId: number;
  added: boolean;
  alreadyExists: boolean;
}

function isObject(
  value: unknown
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getEngineAddResult(
  response: unknown
): EngineAddResult {
  if (!isObject(response)) {
    throw new Error("Invalid add_torrent response from engine");
  }

  const {
    success,
    torrentId,
    added,
    alreadyExists
  } = response;

  if (
    success !== true ||
    typeof torrentId !== "number" ||
    !Number.isInteger(torrentId) ||
    torrentId < 0 ||
    torrentId > 0xFFFFFFFF ||
    typeof added !== "boolean" ||
    typeof alreadyExists !== "boolean" ||
    added === alreadyExists
  ) {
    throw new Error("Invalid add_torrent response from engine");
  }

  return {
    torrentId,
    added,
    alreadyExists
  };
}

function validateCommandResponse(
  response: unknown,
  operation: string
): void {
  if (!isObject(response) || response.success !== true) {
    throw new Error(`Engine ${operation} operation failed`);
  }
}

async function recoverTorrent(
  torrent: TorrentRecord
): Promise<void> {
  let engineResult: EngineAddResult | undefined;

  try {
    // Re-add the torrent to the newly started engine.
    const addResponse = await sendEngineRequest(
      "add_torrent",
      {
        torrentPath: torrent.torrent_path,
        savePath: torrent.save_path
      }
    );

    engineResult = getEngineAddResult(addResponse);

    const newEngineId = engineResult.torrentId;

    // Store the assigned engine ID.
    const updated = updateEngineId(
      torrent.id,
      newEngineId
    );

    if (!updated) {
      throw new Error(
        "Failed to update torrent engine ID in database"
      );
    }

    // Newly added torrents are paused by default.
    // Only resume torrents whose desired state was active.
    if (torrent.desired_state === "active") {
      const resumeResponse = await sendEngineRequest(
        "resume_torrent",
        {
          torrentId: newEngineId
        }
      );

      validateCommandResponse(
        resumeResponse,
        "resume_torrent"
      );
    }

    console.info(
      `[Recovery] Restored "${torrent.name}" (engine ID: ${newEngineId}, added: ${engineResult.added}, already exists: ${engineResult.alreadyExists}, desired state: ${torrent.desired_state})`
    );
  } catch (error) {
    // Remove the engine handle only if this recovery operation
    // actually created it. Never remove a reused handle.
    if (engineResult?.added === true) {
      try {
        await sendEngineRequest(
          "remove_torrent",
          {
            torrentId: engineResult.torrentId
          }
        );

        console.warn(
          `[Recovery] Removed newly created engine handle ${engineResult.torrentId} after recovery failed`
        );
      } catch (cleanupError) {
        console.error(
          `[Recovery] Failed to remove newly created engine handle ${engineResult.torrentId}:`,
          cleanupError
        );
      }
    } else if (engineResult?.alreadyExists === true) {
      console.warn(
        `[Recovery] Left existing engine handle ${engineResult.torrentId} untouched`
      );
    }

    // Keep the permanent SQLite record, but clear its engine mapping.
    clearEngineId(torrent.id);

    console.error(
      `[Recovery] Failed to restore "${torrent.name}":`,
      error
    );
  }
}

export async function recoverTorrents(): Promise<void> {
  console.info("[Recovery] Starting torrent recovery...");

  // Old engine IDs are invalid after an engine restart.
  clearEngineIds();

  const torrents = findAll();

  console.info(
    `[Recovery] Found ${torrents.length} saved torrent(s)`
  );

  for (const torrent of torrents) {
    await recoverTorrent(torrent);
  }

  console.info("[Recovery] Torrent recovery completed");
}
