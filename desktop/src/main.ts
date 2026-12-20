import { app, BrowserWindow, session, ipcMain, dialog } from "electron";
import { configureSessionSecurity } from "./config/security";
import { startBackend, stopBackend } from "./services/backend-manager";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEV_SERVER_URL = "http://localhost:5173";

const isDevelopment = !app.isPackaged;

const FRONTEND_INDEX_PATH = isDevelopment
  ? path.resolve(__dirname, "../../frontend/dist/index.html")
  : path.join(
      process.resourcesPath,
      "frontend",
      "index.html",
    );

const DEV_SERVER_ORIGIN = new URL(DEV_SERVER_URL).origin;

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
let shutdownStarted = false;

function isTrustedURL(url: string): boolean {
  try {
    const parsedURL = new URL(url);

    if (isDevelopment) {
      return parsedURL.origin === DEV_SERVER_ORIGIN;
    }

    return (
      parsedURL.protocol === "file:" &&
      path.resolve(fileURLToPath(parsedURL)) ===
        path.resolve(FRONTEND_INDEX_PATH)
    );
  } catch {
    return false;
  }
}

function registerIPCHandlers(): void {
  ipcMain.handle(
    "dialog:open-torrent-file",
    async (event): Promise<string | null> => {
      const senderURL = event.senderFrame?.url;

      if (!senderURL || !isTrustedURL(senderURL)) {
        throw new Error("Untrusted IPC sender");
      }

      const result = await dialog.showOpenDialog({
        properties: ["openFile"],
        filters: [
          {
            name: "Torrent Files",
            extensions: ["torrent"],
          },
        ],
      });

      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }

      return result.filePaths[0] ?? null;
    },
  );
}

function focusMainWindow(): void {
  if (!mainWindow) return;

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.focus();
}

function createWindow(): void {
  const window = new BrowserWindow({
    title: "BitT",
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });

  mainWindow = window;

  window.once("ready-to-show", () => {
    if (!window.isDestroyed()) {
      window.show();
    }
  });

  window.webContents.setWindowOpenHandler(() => ({
    action: "deny",
  }));

  window.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedURL(url)) {
      event.preventDefault();
    }
  });

  window.webContents.on("will-redirect", (event, url) => {
    if (!isTrustedURL(url)) {
      event.preventDefault();
    }
  });

  window.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    console.error("Renderer process gone:", details);

    if (details.reason !== "clean-exit" && !window.isDestroyed()) {
      window.close();
    }
  });

  window.on("unresponsive", () => {
    console.error("BitT window became unresponsive");
  });

  window.on("responsive", () => {
    console.info("BitT window responsive again");
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  if (isDevelopment) {
    window.loadURL(DEV_SERVER_URL).catch((error) => {
      console.error("Failed to load BitT frontend:", error);
      app.quit();
    });
  } else {
    window.loadFile(FRONTEND_INDEX_PATH).catch((error) => {
      console.error("Failed to load production frontend:", error);
      app.quit();
    });
  }
}

async function shutdownApplication(): Promise<void> {
  if (shutdownStarted) return;

  shutdownStarted = true;
  console.info("[Electron] Shutting down BitT");

  try {
    await stopBackend();
    console.info("[Electron] Backend shutdown completed");
  } catch (error) {
    console.error("[Electron] Backend shutdown failed:", error);
  } finally {
    app.exit(0);
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    focusMainWindow();
  });

  app.whenReady().then(async () => {
    configureSessionSecurity(session.defaultSession, isDevelopment);
    registerIPCHandlers();

    try {
      await startBackend();

      if (isQuitting) {
        await shutdownApplication();
        return;
      }

      createWindow();

      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          createWindow();
        }
      });
    } catch (error) {
      console.error("[Electron] Failed to start BitT:", error);
      app.quit();
    }
  });

  app.on("before-quit", (event) => {
    if (shutdownStarted) return;

    event.preventDefault();
    isQuitting = true;
    void shutdownApplication();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
