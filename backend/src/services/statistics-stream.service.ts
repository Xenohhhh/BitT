
import type { Response } from "express";
import { getAllTorrentStatistics } from "./statistics.service.js";

const POLL_INTERVAL_MS = 1000;
const HEARTBEAT_INTERVAL_MS = 15000;

const clients = new Set<Response>();

let pollingTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let isPolling = false;
let isShuttingDown = false;

function sendEvent(
  client: Response,
  event: string,
  data: unknown,
): void {
  if (client.writableEnded || client.destroyed) {
    return;
  }

  client.write(`event: ${event}\n`);
  client.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function broadcastStatistics(): Promise<void> {
  if (isShuttingDown || isPolling || clients.size === 0) {
    return;
  }

  isPolling = true;

  try {
    const torrents = await getAllTorrentStatistics();

    for (const client of clients) {
      sendEvent(client, "torrents", torrents);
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

export function shutdownStatisticsStream(): void {
  isShuttingDown = true;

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
