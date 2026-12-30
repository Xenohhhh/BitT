import {
  findAll,
  clearEngineIds,
  updateEngineId,
  clearEngineId,
  type TorrentRecord
} from "../repositories/torrent.repository.js";

import {
  sendRecoveryEngineRequest,
  completeEngineRecovery
} from "../engine/engine.client.js";

interface EngineAddResult {
  torrentId: number;
  added: boolean;
  alreadyExists: boolean;
}

class RecoveryCancelledError extends Error {}

interface RecoveryFailure {
  torrentId: string;
  torrentName: string;
  reason: string;
}

function isObject(
  value: unknown
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error);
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
  torrent: TorrentRecord,
  shouldContinue: () => boolean
): Promise<RecoveryFailure | null> {
  let engineResult: EngineAddResult | undefined;

  try {
    if (!shouldContinue())
      throw new RecoveryCancelledError("Torrent recovery cancelled");

    // Re-add the torrent to the newly started engine.
    const addResponse = await sendRecoveryEngineRequest(
      "add_torrent",
      {
        torrentPath: torrent.torrent_path,
        savePath: torrent.save_path,
        desiredPaused: torrent.desired_state === "paused",
        recoveryTorrent: true
      }
    );

    engineResult = getEngineAddResult(addResponse);

    if (!shouldContinue())
      throw new RecoveryCancelledError("Torrent recovery cancelled");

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
      if (!shouldContinue())
        throw new RecoveryCancelledError("Torrent recovery cancelled");
      const resumeResponse = await sendRecoveryEngineRequest(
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

    return null;
  } catch (error) {
    if (error instanceof RecoveryCancelledError || !shouldContinue()) {
      // The engine is being stopped or its generation changed. Avoid more IPC;
      // the new engine will be discarded and the next recovery rebuilds IDs.
      if (engineResult) clearEngineId(torrent.id);
      throw error;
    }

    const reason = getErrorMessage(error);

    // Remove the engine handle only if this recovery operation
    // actually created it. Never remove a reused handle.
    if (engineResult?.added === true) {
      try {
        await sendRecoveryEngineRequest(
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
    try {
      clearEngineId(torrent.id);
    } catch (databaseError) {
      console.error(
        `[Recovery] Failed to clear engine mapping for "${torrent.name}":`,
        databaseError
      );
    }

    console.error(
      `[Recovery] Failed to restore "${torrent.name}":`,
      error
    );

    return {
      torrentId: String(torrent.id),
      torrentName: torrent.name,
      reason
    };
  }
}

export async function recoverTorrents(
  shouldContinue: () => boolean = () => true
): Promise<void> {
  console.info("[Recovery] Starting torrent recovery...");

  // Old engine IDs are invalid after an engine restart.
  clearEngineIds();

  const torrents = findAll();

  console.info(
    `[Recovery] Found ${torrents.length} saved torrent(s)`
  );

  const failures: RecoveryFailure[] = [];

  // Attempt every torrent, even if an earlier restoration fails.
  for (const torrent of torrents) {
    if (!shouldContinue())
      throw new RecoveryCancelledError("Torrent recovery cancelled");
    const failure = await recoverTorrent(torrent, shouldContinue);

    if (failure) {
      failures.push(failure);
    }
  }

  if (failures.length > 0) {
    console.error(
      `[Recovery] Recovery incomplete: ${failures.length} of ${torrents.length} torrent(s) failed`
    );

    for (const failure of failures) {
      console.error(
        `[Recovery] Failed torrent "${failure.torrentName}" (DB ID: ${failure.torrentId}): ${failure.reason}`
      );
    }

    throw new Error(
      `Torrent recovery incomplete: ${failures.length} of ${torrents.length} torrent(s) failed`
    );
  }

  console.info(
    `[Recovery] Successfully restored all ${torrents.length} torrent(s)`
  );

  console.info("[Recovery] Torrent recovery completed");
}

export async function recoverTorrentsAndAcknowledge(
  isCurrentEngineGeneration: () => boolean,
  shouldContinue: () => boolean = () => true
): Promise<void> {
  const canContinue = () =>
    shouldContinue() && isCurrentEngineGeneration();
  await recoverTorrents(canContinue);
  if (!canContinue()) {
    throw new Error("Engine changed before recovery acknowledgement");
  }
  await completeEngineRecovery();
  if (!canContinue()) {
    throw new Error("Engine changed during recovery acknowledgement");
  }
}
