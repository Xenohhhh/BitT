import processManager from "./process_manager.js";
import ipcClient from "./tcp_client.js";

type EngineStatus = {
  status: string;
  [key: string]: unknown;
};

let initialized = false;

// Start the C++ engine and establish authenticated IPC communication.
export async function initializeEngine(): Promise<void> {
  if (
    processManager.isEngineRunning() &&
    ipcClient.getConnectionState() === "CONNECTED"
  ) {
    initialized = false;
    return;
  }

  initialized = false;

  try {
    await processManager.startEngine();
    await ipcClient.connectToEngine();

    const response: unknown = await ipcClient.sendRequest("get_status");

    if (
      typeof response !== "object" ||
      response === null ||
      !("status" in response) ||
      response.status !== "UP"
    ) {
      throw new Error("Engine health check failed");
    }

  } catch (error) {
    initialized = false;

    try {
      if (processManager.getProcessState() === "READY") {
        await processManager.stopEngine();
      } else {
        await ipcClient.disconnect();
      }
    } catch {
      // Preserve the original initialization error.
    }

    throw error;
  }
}

// Gracefully stop the C++ engine.
export async function shutdownEngine(): Promise<void> {
  try {
    await processManager.stopEngine();
  } finally {
    initialized = false;
  }
}

// Check whether the application is ready to use the engine.
export function isEngineInitialized(): boolean {
  return initialized;
}

// Mark the application ready after torrent recovery completes.
export function markEngineInitialized(): void {
  if (
    !processManager.isEngineRunning() ||
    ipcClient.getConnectionState() !== "CONNECTED"
  ) {
    throw new Error("Cannot mark engine initialized: engine is unavailable");
  }

  initialized = true;
}

// Check whether the engine process and IPC are available.
export function isEngineAvailable(): boolean {
  return (
    processManager.isEngineRunning() &&
    ipcClient.getConnectionState() === "CONNECTED"
  );
}

// Get the current engine process state.
export function getEngineState(): string {
  return processManager.getProcessState();
}

// Get engine status through IPC.
export async function getEngineStatus(): Promise<EngineStatus> {
  if (!initialized) {
    throw new Error("Engine is not initialized");
  }

  const response: unknown = await ipcClient.sendRequest("get_status");

  if (
    typeof response !== "object" ||
    response === null ||
    !("status" in response) ||
    typeof response.status !== "string"
  ) {
    throw new Error("Invalid engine status response");
  }

  return response as EngineStatus;
}

// Send ordinary application requests only when recovery is complete.
export async function sendEngineRequest(
  method: string,
  params: Record<string, unknown> = {}
): Promise<unknown> {
  if (!initialized) {
    throw new Error("Engine is not initialized");
  }

  return ipcClient.sendRequest(method, params);
}

// Recovery-only requests: available after IPC reconnects,
// even while ordinary application requests remain blocked.
export async function sendRecoveryEngineRequest(
  method: string,
  params: Record<string, unknown> = {}
): Promise<unknown> {
  if (!isEngineAvailable()) {
    throw new Error("Engine is unavailable during recovery");
  }

  return ipcClient.sendRequest(method, params);
}

// Forward engine lifecycle events.
export function onEngineCrash(callback: (failure: unknown) => void) {
  return processManager.onEngineCrash(callback);
}

export function onEngineRecovered(callback: (event: unknown) => void) {
  return processManager.onEngineRecovered(callback);
}

export function onEngineRestartFailed(callback: (error: unknown) => void) {
  return processManager.onEngineRestartFailed(callback);
}

// Keep readiness false when the engine crashes or restart fails.
processManager.onEngineCrash(() => {
  initialized = false;
});

processManager.onEngineRestartFailed(() => {
  initialized = false;
});

// Acknowledge successful torrent recovery.
export async function completeEngineRecovery(): Promise<void> {
  if (!isEngineAvailable()) {
    throw new Error("Engine is unavailable during recovery acknowledgement");
  }

  const response: unknown = await ipcClient.sendRequest("complete_recovery");

  if (
    typeof response !== "object" ||
    response === null ||
    !("success" in response) ||
    response.success !== true
  ) {
    throw new Error("Engine did not acknowledge recovery completion");
  }
}
