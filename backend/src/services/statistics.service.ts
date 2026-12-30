import { randomUUID } from "node:crypto";
import * as torrentRepository from "../repositories/torrent.repository.js";
import {
  isEngineInitialized,
  sendEngineRequest,
} from "../engine/engine.client.js";
import type { TorrentRecord } from "../repositories/torrent.repository.js";
import { ensureTorrentTotalSize } from "./torrent-metadata.service.js";

export const BACKEND_INSTANCE_ID = randomUUID();

export interface EngineTorrentStatus {
  torrentId: number;
  name: string;
  state: string;
  paused: boolean;
  checking: boolean;
  progress: number;
  // Libtorrent torrent_status.total: bytes requested for download, not the
  // immutable total size represented by the .torrent metadata.
  downloaded: number;
  total: number;
  downloadRate: number;
  uploadRate: number;
  connectedPeers: number;
  connectedSeeds: number;
  totalWanted: number;
  totalWantedDone: number;
  uploadMode?: boolean;
  errorFile?: number;
  error?: {
    kind: "storage" | "torrent";
    code: number;
    category: string;
    message: string;
    file: string;
    operation: number;
    diskFull: boolean;
  } | null;
}

export interface TorrentWithStatistics extends TorrentRecord {
  engineStatus: EngineTorrentStatus | null;
}

export interface VersionedTorrentStatistics {
  instanceId: string;
  version: number;
  torrents: TorrentWithStatistics[];
}

function isExpectedEngineUnavailableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if (
    error.message === "Engine is not initialized" ||
    error.message === "C++ engine terminated unexpectedly" ||
    error.message === "Server ended the connection" ||
    error.message === "Connection closed" ||
    error.message === "Connection closed before connecting" ||
    /^Cannot send request: socket is (DISCONNECTED|CONNECTING)$/.test(
      error.message,
    )
  ) {
    return true;
  }

  const code = (error as NodeJS.ErrnoException).code;
  return code === "ECONNRESET" || code === "EPIPE" || code === "ENOTCONN";
}

let lastStatisticsVersion = 0;

export function normalizeEngineTorrentStatus(
  response: unknown,
): EngineTorrentStatus {
  if (typeof response !== "object" || response === null) {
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
    "totalWantedDone",
  ];

  for (const field of numericFields) {
    if (typeof data[field] !== "number" || !Number.isFinite(data[field])) {
      throw new Error(`Invalid engine statistics field: ${field}`);
    }
  }

  if (
    typeof data.name !== "string" ||
    typeof data.state !== "string" ||
    typeof data.paused !== "boolean" ||
    typeof data.checking !== "boolean"
  ) {
    throw new Error("Invalid engine statistics metadata");
  }

  if (data.uploadMode !== undefined && typeof data.uploadMode !== "boolean") {
    throw new Error("Invalid engine statistics upload mode");
  }
  if (data.errorFile !== undefined &&
      (typeof data.errorFile !== "number" || !Number.isInteger(data.errorFile))) {
    throw new Error("Invalid engine statistics error file");
  }
  if (data.error !== undefined && data.error !== null) {
    const error = data.error as Record<string, unknown>;
    if (
      (error.kind !== "storage" && error.kind !== "torrent") ||
      typeof error.code !== "number" || !Number.isInteger(error.code) ||
      typeof error.category !== "string" ||
      typeof error.message !== "string" ||
      typeof error.file !== "string" ||
      typeof error.operation !== "number" || !Number.isInteger(error.operation) ||
      typeof error.diskFull !== "boolean"
    ) {
      throw new Error("Invalid engine statistics error");
    }
  }

  if (
    (data.progress as number) < 0 ||
    (data.progress as number) > 1 ||
    numericFields.some(
      (field) => field !== "progress" && (data[field] as number) < 0,
    )
  ) {
    throw new Error("Engine statistics contain invalid values");
  }

  const status = {
    ...(data as unknown as EngineTorrentStatus),
    error: (data.error as EngineTorrentStatus["error"]) ?? null,
  };
  const state = status.state.trim().toLowerCase();

  // The engine's paused flag is the observed pause acknowledgement. Desired
  // state is user intent and must not suppress rates before the engine agrees.
  if (status.paused) {
    return {
      ...status,
      downloadRate: 0,
      uploadRate: 0,
    };
  }

  // A seeder may upload, but has no remaining download work.
  if (state === "seeding") {
    return {
      ...status,
      downloadRate: 0,
    };
  }

  return status;
}

async function getTorrentStatistics(
  torrent: TorrentRecord,
): Promise<TorrentWithStatistics> {
  const currentTorrent = await ensureTorrentTotalSize(torrent);

  if (currentTorrent.engine_id === null) {
    return {
      ...currentTorrent,
      engineStatus: null,
    };
  }

  if (!isEngineInitialized()) {
    return {
      ...currentTorrent,
      engineStatus: null,
    };
  }

  const response = await sendEngineRequest("get_torrent_status", {
    torrentId: currentTorrent.engine_id,
  });

  const engineStatus = normalizeEngineTorrentStatus(response);

  return {
    ...currentTorrent,
    engineStatus,
  };
}

// Retrieve persistent records and their current engine statistics.
export async function getAllTorrentStatistics(): Promise<
  TorrentWithStatistics[]
> {
  return (await getVersionedTorrentStatistics()).torrents;
}

// Assign a version when the snapshot starts so slower, older HTTP snapshots
// can be rejected if a newer SSE or HTTP snapshot has already been applied.
export async function getVersionedTorrentStatistics(): Promise<VersionedTorrentStatistics> {
  lastStatisticsVersion = Math.max(Date.now(), lastStatisticsVersion + 1);
  const version = lastStatisticsVersion;

  const torrents = torrentRepository.findAll();

  const statistics = await Promise.all(
    torrents.map(async (torrent) => {
      try {
        return await getTorrentStatistics(torrent);
      } catch (error) {
        if (!isExpectedEngineUnavailableError(error)) {
          console.error(
            `Failed to retrieve statistics for torrent ${torrent.id}:`,
            error,
          );
        }

        const persistentTorrent =
          torrentRepository.findById(torrent.id) ?? torrent;

        return {
          ...persistentTorrent,
          engineStatus: null,
        };
      }
    }),
  );

  return {
    instanceId: BACKEND_INSTANCE_ID,
    version,
    torrents: statistics,
  };
}
