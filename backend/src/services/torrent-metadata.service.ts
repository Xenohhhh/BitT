import { sendEngineRequest } from "../engine/engine.client.js";
import * as torrentRepository from "../repositories/torrent.repository.js";
import type { TorrentRecord } from "../repositories/torrent.repository.js";

const metadataInspectionAttempts = new Map<string, number>();
const METADATA_RETRY_INTERVAL_MS = 30_000;

export interface TorrentMetadata {
  name: string;
  totalSize: string;
  infoHashes: {
    v1?: string;
    v2?: string;
  };
  files: Array<{ path: string; size: string }>;
}

export interface TorrentInspectionResult {
  success: true;
  metadata: TorrentMetadata;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function validateTorrentInspection(
  response: unknown,
): TorrentInspectionResult {
  if (!isObject(response) || response.success !== true) {
    throw new Error("Failed to inspect torrent metadata");
  }

  const metadata = response.metadata;
  if (
    !isObject(metadata) ||
    typeof metadata.name !== "string" ||
    metadata.name.trim().length === 0
  ) {
    throw new Error("Invalid torrent inspection metadata");
  }

  const rawTotalSize = metadata.totalSize;
  let totalSize: string;

  if (typeof rawTotalSize === "string") {
    if (!/^(0|[1-9]\d*)$/.test(rawTotalSize)) {
      throw new Error("Invalid torrent total size");
    }
    totalSize = rawTotalSize;
  } else if (
    typeof rawTotalSize === "number" &&
    Number.isSafeInteger(rawTotalSize) &&
    rawTotalSize >= 0
  ) {
    // Accept older engine builds that serialized safe byte counts as JSON numbers.
    totalSize = String(rawTotalSize);
  } else {
    throw new Error("Invalid torrent total size");
  }

  if (BigInt(totalSize) > 9223372036854775807n) {
    throw new Error("Invalid torrent total size");
  }

  const infoHashes = metadata.infoHashes;
  if (!isObject(infoHashes)) {
    throw new Error("Torrent info hashes are missing");
  }

  const v1 = infoHashes.v1;
  const v2 = infoHashes.v2;
  if (
    (v1 !== undefined &&
      (typeof v1 !== "string" || !/^[a-fA-F0-9]{40}$/.test(v1))) ||
    (v2 !== undefined &&
      (typeof v2 !== "string" || !/^[a-fA-F0-9]{64}$/.test(v2)))
  ) {
    throw new Error("Invalid torrent info hash format");
  }
  if (v1 === undefined && v2 === undefined) {
    throw new Error("Torrent does not contain a valid info hash");
  }

  if (
    !Array.isArray(metadata.files) ||
    metadata.files.some(
      (file) => !isObject(file) || typeof file.path !== "string" ||
        file.path.trim().length === 0 ||
        !(
          (typeof file.size === "string" && /^(0|[1-9]\d*)$/.test(file.size)) ||
          (typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size >= 0)
        )
    )
  ) {
    throw new Error("Invalid torrent file manifest");
  }

  return {
    success: true,
    metadata: {
      name: metadata.name,
      totalSize,
      infoHashes: {
        ...(v1 === undefined ? {} : { v1: v1 as string }),
        ...(v2 === undefined ? {} : { v2: v2 as string }),
      },
      files: metadata.files.map((file) => ({
        path: (file as { path: string }).path,
        size: String((file as { size: string | number }).size),
      })),
    },
  };
}

export async function inspectTorrentMetadata(
  torrentPath: string,
): Promise<TorrentInspectionResult> {
  const response = await sendEngineRequest("inspect_torrent", { torrentPath });
  return validateTorrentInspection(response);
}

export async function ensureTorrentTotalSize(
  torrent: TorrentRecord,
): Promise<TorrentRecord> {
  if (torrent.total_size !== null) {
    return torrent;
  }

  const lastAttempt = metadataInspectionAttempts.get(torrent.id) ?? 0;
  if (Date.now() - lastAttempt < METADATA_RETRY_INTERVAL_MS) {
    return torrent;
  }

  metadataInspectionAttempts.set(torrent.id, Date.now());
  try {
    const inspection = await inspectTorrentMetadata(torrent.torrent_path);
    const totalSize = inspection.metadata.totalSize;
    torrentRepository.updateTotalSize(torrent.id, totalSize);
    return { ...torrent, total_size: totalSize };
  } catch {
    // Missing or inaccessible source metadata stays unknown; never infer a size.
    return torrent;
  }
}