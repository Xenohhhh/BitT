import { app } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { resolveBackendDataDirectory } from "./qa-profile";

const BACKEND_PORT = 3000;
const HEALTH_URL = `http://127.0.0.1:${BACKEND_PORT}/health`;

const STARTUP_TIMEOUT_MS = 30_000;
const HEALTH_CHECK_INTERVAL_MS = 500;
// Backend HTTP/recovery drain is capped at 7s, engine shutdown at 30s,
// followed by a 5s force-kill grace. Keep 13s for process and IPC cleanup.
const SHUTDOWN_TIMEOUT_MS = 55_000;

const MAX_RESTART_ATTEMPTS = 3;
const RESTART_DELAYS_MS = [1000, 2000, 4000];
const STABLE_RUNTIME_MS = 60_000;

let backendProcess: ChildProcess | null = null;
let stopping = false;
let restartPromise: Promise<void> | null = null;
let restartAttempts = 0;
let recoveryAbortController: AbortController | null = null;

function waitWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<"completed" | "aborted"> {
  if (signal?.aborted) {
    return Promise.resolve("aborted");
  }

  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve("aborted");
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve("completed");
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortRecoveryWaits(): void {
  if (recoveryAbortController) {
    recoveryAbortController.abort();
    recoveryAbortController = null;
  }
}

function delay(ms: number): Promise<void> {
  return waitWithSignal(ms).then(() => undefined);
}

function getBackendPaths() {
  const qaProfileArgument = process.argv.find((arg) => arg.startsWith("--bitt-qa-profile="));
  const qaProfilePath = qaProfileArgument ? app.getPath("userData") : undefined;
  if (app.isPackaged) {
    const resourcesPath = process.resourcesPath;

    return {
      nodeExecutable: path.join(resourcesPath, "runtime", "node.exe"),
      backendDirectory: path.join(resourcesPath, "backend"),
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
      dataDirectory: resolveBackendDataDirectory({
        isPackaged: true,
        userDataPath: app.getPath("userData"),
        developmentDataPath: "",
        qaProfilePath,
      }),
    };
  }

  const projectRoot = path.resolve(__dirname, "../../..");
  const backendDirectory = path.join(projectRoot, "backend");

  return {
    nodeExecutable: "node",
    backendDirectory,
    backendEntry: path.join(backendDirectory, "dist", "server.js"),
    engineExecutable: path.join(
      projectRoot,
      "engine",
      "build-vcpkg2",
      "Release",
      "tcp_server.exe",
    ),
    dataDirectory: resolveBackendDataDirectory({
      isPackaged: false,
      userDataPath: app.getPath("userData"),
      developmentDataPath: path.join(backendDirectory, "data"),
      qaDataDirectory: process.env.BITT_QA_DATA_DIR,
      qaProfilePath,
    }),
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

async function waitForBackendReady(
  child: ChildProcess,
  getSpawnError: () => Error | null,
): Promise<void> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < STARTUP_TIMEOUT_MS) {
    if (stopping) {
      throw new Error("Backend startup cancelled");
    }

    const spawnError = getSpawnError();
    if (spawnError) {
      throw spawnError;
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

        const postFetchError = getSpawnError();
        if (postFetchError) {
          throw postFetchError;
        }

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
      // Backend may still be starting.
    }

    await delay(HEALTH_CHECK_INTERVAL_MS);
  }

  throw new Error(
    `Backend did not become ready within ${STARTUP_TIMEOUT_MS}ms`,
  );
}

async function launchBackendProcess(): Promise<ChildProcess> {
  if (backendProcess) {
    throw new Error("Backend process is already running");
  }

  if (stopping) {
    throw new Error("Cannot start backend during shutdown");
  }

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
  let spawnError: Error | null = null;
  let isReady = false;

  child.stdout?.on("data", (data: Buffer) => {
    process.stdout.write(`[Backend] ${data.toString()}`);
  });

  child.stderr?.on("data", (data: Buffer) => {
    process.stderr.write(`[Backend] ${data.toString()}`);
  });

  child.on("error", (error) => {
    spawnError = error;
    console.error("[Backend] Process error:", error);
  });

  child.on("exit", (code, signal) => {
    console.info("[Backend] Process exited", { code, signal });

    if (backendProcess === child) {
      backendProcess = null;
    }

    if (!stopping && isReady) {
      console.error(
        "[Backend] Backend terminated unexpectedly",
        { code, signal },
      );

      scheduleBackendRecovery();
    }
  });

  try {
    await waitForBackendReady(child, () => spawnError);

    if (stopping) {
      throw new Error("Backend startup cancelled");
    }

    if (child.exitCode !== null || child.signalCode !== null || backendProcess !== child) {
      throw new Error("Backend exited before becoming ready");
    }

    isReady = true;
    console.info("[Backend] Backend is ready");

    return child;
  } catch (error) {
    console.error("[Backend] Startup failed:", error);

    if (child.exitCode === null && child.signalCode === null && !spawnError) {
      child.kill();
      await waitForBackendExit(child);
    }

    if (backendProcess === child) {
      backendProcess = null;
    }

    throw error;
  }
}

function scheduleBackendRecovery(): void {
  if (restartPromise || stopping) {
    return;
  }

  restartPromise = recoverBackend().finally(() => {
    restartPromise = null;
  });
}

async function recoverBackend(): Promise<void> {
  console.warn("[Backend] Starting automatic backend recovery");

  const abortController = new AbortController();
  recoveryAbortController = abortController;

  try {
    while (
      restartAttempts < MAX_RESTART_ATTEMPTS &&
      !stopping
    ) {
      const attempt = restartAttempts + 1;
      const waitMs = RESTART_DELAYS_MS[restartAttempts];

      restartAttempts++;

      console.info(
        `[Backend] Restart attempt ${attempt}/${MAX_RESTART_ATTEMPTS} in ${waitMs}ms`,
      );

      const waitResult = await waitWithSignal(waitMs, abortController.signal);

      if (waitResult === "aborted" || stopping) {
        return;
      }

      try {
        const child = await launchBackendProcess();

        if (stopping) {
          return;
        }

        console.info(
          `[Backend] Automatic recovery succeeded (attempt ${attempt})`,
        );

        // Monitor this process for the stable-runtime threshold.
        // Abort the timer immediately when the child exits or shutdown begins.
        const monitorAbort = new AbortController();
        const onShutdownAbort = () => monitorAbort.abort();
        abortController.signal.addEventListener("abort", onShutdownAbort, { once: true });

        let outcome: "exited" | "stable" | "aborted";
        try {
          outcome = await Promise.race([
            waitForBackendExit(child).then(() => "exited" as const),
            waitWithSignal(STABLE_RUNTIME_MS, monitorAbort.signal).then((result) =>
              result === "completed" ? ("stable" as const) : ("aborted" as const),
            ),
          ]);
        } finally {
          abortController.signal.removeEventListener("abort", onShutdownAbort);
          monitorAbort.abort();
        }

        if (stopping || outcome === "aborted") {
          return;
        }

        if (
          outcome === "stable" &&
          backendProcess === child &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          restartAttempts = 0;

          console.info(
            "[Backend] Stable runtime reached. Restart counter reset.",
          );

          return;
        }

        console.warn(
          "[Backend] Recovered backend exited before reaching stable runtime.",
        );
        // Continue the recovery loop to consume remaining retry attempts.
      } catch (error) {
        if (stopping) {
          return;
        }

        console.error(
          `[Backend] Recovery attempt ${attempt} failed:`,
          error,
        );
      }
    }

    if (!stopping) {
      console.error(
        `[Backend] Recovery exhausted ${MAX_RESTART_ATTEMPTS} attempts.`,
      );
    }
  } finally {
    if (recoveryAbortController === abortController) {
      recoveryAbortController = null;
    }
  }
}

export async function startBackend(): Promise<void> {
  if (backendProcess || restartPromise) {
    throw new Error("Backend lifecycle is already active");
  }

  stopping = false;
  restartAttempts = 0;

  await launchBackendProcess();
}

export async function stopBackend(): Promise<void> {
  stopping = true;
  abortRecoveryWaits();

  console.info("[Backend] Shutdown requested");

  const child = backendProcess;

  if (!child) {
    if (restartPromise) {
      await restartPromise;
    }

    return;
  }

  console.info("[Backend] Requesting graceful shutdown");

  if (child.exitCode === null && child.signalCode === null) {
    child.stdin?.write("SHUTDOWN\n");

    const shutdownAbort = new AbortController();
    let exited: boolean;
    try {
      exited = await Promise.race([
        waitForBackendExit(child).then(() => true),
        waitWithSignal(SHUTDOWN_TIMEOUT_MS, shutdownAbort.signal).then(() => false),
      ]);
    } finally {
      shutdownAbort.abort();
    }

    if (!exited && child.exitCode === null && child.signalCode === null) {
      console.error(
        "[Backend] Graceful shutdown timed out; terminating",
      );

      child.kill();

      await waitForBackendExit(child);
    }
  }

  if (backendProcess === child) {
    backendProcess = null;
  }

  if (restartPromise) {
    await restartPromise;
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
