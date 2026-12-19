import app from "./app.js";
import { initializeEngine, shutdownEngine } from "./engine/engine.client.js";
import { recoverTorrents } from "./services/recovery.service.js";
import { closeDatabase } from "./database/connection.js";
import { shutdownStatisticsStream } from "./services/statistics-stream.service.js";

const PORT = Number(process.env.PORT) || 3000;

let server: ReturnType<typeof app.listen> | null = null;
let isShuttingDown = false;
let shutdownRequested = false;

async function startServer(): Promise<void> {
  try {
    await initializeEngine();
    console.log("C++ engine initialized successfully");

    await recoverTorrents();

    server = app.listen(PORT, "127.0.0.1", () => {
      console.log(`Backend listening on port ${PORT}`);
    });
  } catch (error) {
    console.error("Backend startup failed:", error);
    process.exitCode = 1;
    void stopServer("STARTUP_FAILURE");
  }
}

async function stopServer(reason: string): Promise<void> {
  if (isShuttingDown) return;

  isShuttingDown = true;
  console.log(`${reason}: Shutting down backend...`);

  try {
    // Stop statistics polling and close active SSE connections.
    shutdownStatisticsStream();

    // Stop accepting HTTP connections and wait for active requests.
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });

      server = null;
    }

    // Stop the C++ engine.
    await shutdownEngine();

    // Close the SQLite database.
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
