
import type { Response } from "express";
import { getVersionedTorrentStatistics } from "./statistics.service.js";

const POLL_INTERVAL_MS = 1000;
const HEARTBEAT_INTERVAL_MS = 15000;

const clients = new Set<Response>();

let pollingTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let isPolling = false;
let isPaused = false;
let isShuttingDown = false;

function sendEvent(
  client: Response,
  event: string,
  data: unknown,
  id?: number,
): void {
  if (client.writableEnded || client.destroyed) {
    return;
  }

  if (id !== undefined) {
    client.write(`id: ${id}\n`);
  }
  client.write(`event: ${event}\n`);
  client.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function broadcastStatistics(): Promise<void> {
  if (
    isShuttingDown ||
    isPaused ||
    isPolling ||
    clients.size === 0
  ) {
    return;
  }

  isPolling = true;

  try {
    const snapshot = await getVersionedTorrentStatistics();

    // Recovery may have started while statistics were being fetched.
    if (isPaused || isShuttingDown) {
      return;
    }

    for (const client of clients) {
      sendEvent(client, "torrents", snapshot.torrents, snapshot.version);
    }
  } catch (error) {
    console.error("Failed to broadcast torrent statistics:", error);
  } finally {
    isPolling = false;
  }
}

function startBroadcasting(): void {
  if (pollingTimer !== null || isShuttingDown) {
    return;
  }

  void broadcastStatistics();

  pollingTimer = setInterval(() => {
    void broadcastStatistics();
  }, POLL_INTERVAL_MS);

  heartbeatTimer = setInterval(() => {
    for (const client of clients) {
      if (!client.writableEnded && !client.destroyed) {
        client.write(": heartbeat\n\n");
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function stopBroadcasting(): void {
  if (pollingTimer !== null) {
    clearInterval(pollingTimer);
    pollingTimer = null;
  }

  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

// Pause statistics requests while the engine is unavailable or recovering.
export function pauseStatisticsPolling(): void {
  isPaused = true;
}

// Resume polling after torrent recovery has completed.
export function resumeStatisticsPolling(): void {
  if (isShuttingDown) {
    return;
  }

  isPaused = false;

  if (clients.size > 0) {
    startBroadcasting();
    void broadcastStatistics();
  }
}

export function shutdownStatisticsStream(): void {
  isShuttingDown = true;
  isPaused = true;

  stopBroadcasting();

  for (const client of clients) {
    if (!client.writableEnded && !client.destroyed) {
      client.end();
    }
  }

  clients.clear();
}

export function subscribeToTorrentStatistics(
  client: Response,
): void {
  if (isShuttingDown) {
    client.end();
    return;
  }

  clients.add(client);

  if (clients.size === 1) {
    startBroadcasting();
  }

  client.on("close", () => {
    clients.delete(client);

    if (clients.size === 0) {
      stopBroadcasting();
    }
  });
}
