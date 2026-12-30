import app from "./app.js";
import {
  initializeEngine,
  shutdownEngine,
  markEngineInitialized,
  isEngineAvailable,
  onEngineCrash,
  onEngineRecovered,
} from "./engine/engine.client.js";
import { recoverTorrentsAndAcknowledge } from "./services/recovery.service.js";
import { closeDatabase } from "./database/connection.js";
import {
  shutdownStatisticsStream,
  pauseStatisticsPolling,
  resumeStatisticsPolling,
} from "./services/statistics-stream.service.js";

const PORT = Number(process.env.PORT) || 3000;

let server: ReturnType<typeof app.listen> | null = null;
let isShuttingDown = false;
let shutdownRequested = false;

// Recovery coordination.
let engineGeneration = 0;
let recoveryRequested = false;
let recoveryTask: Promise<void> | null = null;

// Run recovery operations serially.
async function runRecoveryQueue(): Promise<void> {
  while (recoveryRequested && !isShuttingDown) {
    recoveryRequested = false;

    const generation = engineGeneration;

    if (!isEngineAvailable()) {
      console.warn(
        "[Recovery] Engine unavailable. Waiting for another recovery event."
      );
      continue;
    }

    console.info("[Recovery] Starting coordinated torrent recovery...");

    try {
      await recoverTorrentsAndAcknowledge(
        () => generation === engineGeneration && isEngineAvailable(),
        () => !isShuttingDown
      );
    } catch (error) {
      // An outdated recovery must never affect a newer engine generation.
      if (
        generation !== engineGeneration ||
        !isEngineAvailable()
      ) {
        console.warn(
          "[Recovery] Recovery interrupted by an engine lifecycle change."
        );
        continue;
      }

      throw error;
    }

    if (isShuttingDown) {
      return;
    }

    // Do not mark an outdated engine generation as ready.
    if (
      generation !== engineGeneration ||
      !isEngineAvailable()
    ) {
      console.warn(
        "[Recovery] Engine changed during recovery. Discarding readiness."
      );
      continue;
    }

    markEngineInitialized();
    resumeStatisticsPolling();

    console.info(
      "[Recovery] Torrent recovery completed. Backend is ready."
    );
  }
}

// Request recovery without allowing concurrent recovery operations.
function requestRecovery(): Promise<void> {
  recoveryRequested = true;

  if (!recoveryTask) {
    recoveryTask = runRecoveryQueue().finally(() => {
      recoveryTask = null;

      // Handle a request that arrived as the previous task was finishing.
      if (recoveryRequested && !isShuttingDown) {
        void requestRecovery().catch((error) => {
          console.error(
            "[Recovery] Queued recovery failed:",
            error
          );
        });
      }
    });
  }

  return recoveryTask;
}

// Engine crash invalidates the current recovery generation.
onEngineCrash(() => {
  engineGeneration++;
  recoveryRequested = false;

  console.warn(
    `[Recovery] Engine crashed. Generation is now ${engineGeneration}.`
  );

  pauseStatisticsPolling();
});

// Restore torrents after the process manager reconnects the engine.
onEngineRecovered((event) => {
  if (isShuttingDown) {
    return;
  }

  console.info(
    "[Recovery] Engine restarted. Requesting torrent recovery.",
    event
  );

  void requestRecovery().catch((error) => {
    console.error(
      "[Recovery] Engine recovery failed. Backend remains unavailable:",
      error
    );
  });
});

async function startServer(): Promise<void> {
  try {
    await initializeEngine();

    console.log("C++ engine initialized successfully");

    // Startup recovery uses the same serialized coordinator.
    await requestRecovery();

    if (!isShuttingDown) {
      server = app.listen(PORT, "127.0.0.1", () => {
        console.log(`Backend listening on port ${PORT}`);
      });
    }
  } catch (error) {
    console.error("Backend startup failed:", error);
    process.exitCode = 1;
    void stopServer("STARTUP_FAILURE");
  }
}

async function stopServer(reason: string): Promise<void> {
  if (isShuttingDown) return;

  isShuttingDown = true;
  recoveryRequested = false;

  console.log(`${reason}: Shutting down backend...`);

  try {
    shutdownStatisticsStream();

    if (server) {
      await new Promise<void>((resolve, reject) => {
        const httpServer = server!;
        const forceCloseTimer = setTimeout(() => {
          httpServer.closeAllConnections();
        }, 2000);
        httpServer.close((error) => {
          clearTimeout(forceCloseTimer);
          if (error) reject(error);
          else resolve();
        });
      });

      server = null;
    }

    // Let an existing recovery operation finish before closing its dependencies.
    if (recoveryTask) {
      await recoveryTask.catch((error) => {
        console.error(
          "[Recovery] Recovery task ended during shutdown:",
          error
        );
      });
    }

    await shutdownEngine();

    closeDatabase();

    process.stdin.pause();
    process.stdin.destroy();

    console.log("Backend shutdown completed");
  } catch (error) {
    console.error("Backend shutdown failed:", error);
    process.exitCode = 1;
  }
}

process.on("SIGINT", () => {
  void stopServer("SIGINT");
});

process.on("SIGTERM", () => {
  void stopServer("SIGTERM");
});

// Electron sends this command through the backend process's stdin.
if (!process.stdin.destroyed) {
  process.stdin.setEncoding("utf8");

  let inputBuffer = "";

  process.stdin.on("data", (chunk: string) => {
    inputBuffer += chunk;

    const commands = inputBuffer.split("\n");
    inputBuffer = commands.pop() ?? "";

    for (const command of commands) {
      if (command.trim() === "SHUTDOWN") {
        shutdownRequested = true;
        void stopServer("ELECTRON_SHUTDOWN");
      }
    }
  });
}

// Log unexpected closure of Electron's control input.
process.stdin.on("end", () => {
  if (!shutdownRequested) {
    console.warn("Backend control input closed unexpectedly");
  }
});

void startServer();
