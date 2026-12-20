
import { app } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";

const BACKEND_PORT = 3000;
const HEALTH_URL = `http://127.0.0.1:${BACKEND_PORT}/health`;

const STARTUP_TIMEOUT_MS = 30_000;
const HEALTH_CHECK_INTERVAL_MS = 500;
const SHUTDOWN_TIMEOUT_MS = 15_000;

let backendProcess: ChildProcess | null = null;
let stopping = false;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getBackendPaths() {
  if (app.isPackaged) {
    const resourcesPath = process.resourcesPath;

    return {
      nodeExecutable: path.join(
        resourcesPath,
        "runtime",
        "node.exe",
      ),
      backendDirectory: path.join(
        resourcesPath,
        "backend",
      ),
      backendEntry: path.join(
        resourcesPath,
        "backend",
        "dist",
        "server.js",
      ),
      engineExecutable: path.join(
        resourcesPath,
        "engine",
        "tcp_server.exe",
      ),
      dataDirectory: path.join(
        app.getPath("userData"),
        "data",
      ),
    };
  }

  const projectRoot = path.resolve(__dirname, "../../..");
  const backendDirectory = path.join(projectRoot, "backend");

  return {
    nodeExecutable: "node",
    backendDirectory,
    backendEntry: path.join(
      backendDirectory,
      "dist",
      "server.js",
    ),
    engineExecutable: path.join(
      projectRoot,
      "engine",
      "build-vcpkg2",
      "Release",
      "tcp_server.exe",
    ),
    dataDirectory: path.join(backendDirectory, "data"),
  };
}

function waitForBackendExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    child.once("exit", () => resolve());
  });
}

async function waitForBackendReady(child: ChildProcess): Promise<void> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < STARTUP_TIMEOUT_MS) {
    if (stopping) {
      throw new Error("Backend startup cancelled");
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("Backend exited before becoming ready");
    }

    try {
      const response = await fetch(HEALTH_URL, {
        signal: AbortSignal.timeout(1500),
      });

      if (response.ok) {
        const body: unknown = await response.json();

        if (
          typeof body === "object" &&
          body !== null &&
          "success" in body &&
          body.success === true &&
          "service" in body &&
          body.service === "bitt-backend" &&
          "status" in body &&
          body.status === "UP"
        ) {
          return;
        }
      }
    } catch {
      // The backend may still be starting.
    }

    await delay(HEALTH_CHECK_INTERVAL_MS);
  }

  throw new Error(
    `Backend did not become ready within ${STARTUP_TIMEOUT_MS}ms`,
  );
}

export async function startBackend(): Promise<void> {
  if (backendProcess) {
    throw new Error("Backend process is already running");
  }

  stopping = false;

  const paths = getBackendPaths();
  const backendToken = randomBytes(32).toString("hex");

  console.info("[Backend] Starting backend process");

  const child = spawn(paths.nodeExecutable, [paths.backendEntry], {
    cwd: paths.backendDirectory,
    env: {
      ...process.env,
      BITT_IPC_TOKEN: backendToken,
      BITT_DATA_DIR: paths.dataDirectory,
      ENGINE_EXECUTABLE_PATH: paths.engineExecutable,
      PORT: String(BACKEND_PORT),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });

  backendProcess = child;

  child.stdout?.on("data", (data: Buffer) => {
    process.stdout.write(`[Backend] ${data.toString()}`);
  });

  child.stderr?.on("data", (data: Buffer) => {
    process.stderr.write(`[Backend] ${data.toString()}`);
  });

  child.on("error", (error) => {
    console.error("[Backend] Process error:", error);
  });

  child.on("exit", (code, signal) => {
    console.info("[Backend] Process exited", { code, signal });

    if (backendProcess === child) {
      backendProcess = null;
    }
  });

  try {
    await waitForBackendReady(child);
    console.info("[Backend] Backend is ready");
  } catch (error) {
    console.error("[Backend] Startup failed:", error);

    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await waitForBackendExit(child);
    }

    if (backendProcess === child) {
      backendProcess = null;
    }

    throw error;
  }
}

export async function stopBackend(): Promise<void> {
  const child = backendProcess;

  if (!child) return;

  stopping = true;
  console.info("[Backend] Requesting graceful shutdown");

  if (child.exitCode === null && child.signalCode === null) {
    child.stdin?.write("SHUTDOWN\n");

    const exited = await Promise.race([
      waitForBackendExit(child).then(() => true),
      delay(SHUTDOWN_TIMEOUT_MS).then(() => false),
    ]);

    if (!exited && child.exitCode === null && child.signalCode === null) {
      console.error("[Backend] Graceful shutdown timed out; terminating");
      child.kill();
      await waitForBackendExit(child);
    }
  }

  if (backendProcess === child) {
    backendProcess = null;
  }

  console.info("[Backend] Shutdown finished");
}

export function isBackendRunning(): boolean {
  return (
    backendProcess !== null &&
    backendProcess.exitCode === null &&
    backendProcess.signalCode === null
  );
}
