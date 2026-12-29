import { app, BrowserWindow, session, ipcMain, dialog } from "electron";
import { configureSessionSecurity } from "./config/security";
import { startBackend, stopBackend } from "./services/backend-manager";
import { configureQaProfile, verifyQaProfilePaths } from "./services/qa-profile";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let qaProfilePath: string | undefined;
let qaProfileInitializationFailed = false;

try {
  const projectRoot = path.resolve(__dirname, "../..");
  qaProfilePath = configureQaProfile(app, process.argv, [
    path.join(projectRoot, "backend", "data"),
    ...(process.env.BITT_QA_DATA_DIR ? [process.env.BITT_QA_DATA_DIR] : []),
  ]);
} catch (error) {
  qaProfileInitializationFailed = true;
  console.error(
    "[Electron] QA profile initialization failed; startup is stopping without using the normal profile:",
    error,
  );
  app.exit(1);
}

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

type PickerResult =
  | { status: "selected"; path: string }
  | { status: "canceled" }
  | { status: "error"; message: string };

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
  const isTrustedSender = (event: Electron.IpcMainInvokeEvent): boolean => {
    const senderFrame = event.senderFrame;

    return Boolean(
      senderFrame &&
        isTrustedURL(senderFrame.url),
    );
  };

  ipcMain.handle(
    "dialog:open-torrent-file",
    async (event): Promise<PickerResult> => {
      if (!isTrustedSender(event)) {
        return { status: "error", message: "The file picker request was rejected." };
      }

      try {
        const result = mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showOpenDialog(mainWindow, {
              properties: ["openFile"],
              filters: [{ name: "Torrent Files", extensions: ["torrent"] }],
            })
          : await dialog.showOpenDialog({
              properties: ["openFile"],
              filters: [{ name: "Torrent Files", extensions: ["torrent"] }],
            });

        if (result.canceled || result.filePaths.length === 0) {
          return { status: "canceled" };
        }

        const selectedPath = result.filePaths[0];
        if (
          !selectedPath ||
          !path.isAbsolute(selectedPath) ||
          path.extname(selectedPath).toLowerCase() !== ".torrent"
        ) {
          return { status: "error", message: "Select a valid .torrent file." };
        }

        const selectedFile = await stat(selectedPath);
        await access(selectedPath, constants.R_OK);
        if (!selectedFile.isFile()) {
          return { status: "error", message: "The selected torrent file is not readable." };
        }

        return { status: "selected", path: selectedPath };
      } catch (error) {
        console.error("[Electron] Unable to open torrent file picker:", error);
        return { status: "error", message: "Unable to open the torrent file picker." };
      }
    },
  );

  ipcMain.handle(
    "dialog:open-download-directory",
    async (event): Promise<PickerResult> => {
      if (!isTrustedSender(event)) {
        return { status: "error", message: "The folder picker request was rejected." };
      }

      try {
        const result = mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showOpenDialog(mainWindow, {
              properties: ["openDirectory"],
            })
          : await dialog.showOpenDialog({
              properties: ["openDirectory"],
            });

        if (result.canceled || result.filePaths.length === 0) {
          return { status: "canceled" };
        }

        const selectedPath = result.filePaths[0];
        if (!selectedPath || !path.isAbsolute(selectedPath)) {
          return { status: "error", message: "Select a valid download directory." };
        }

        const selectedDirectory = await stat(selectedPath);
        await access(
          selectedPath,
          constants.R_OK | constants.W_OK | constants.X_OK,
        );
        if (!selectedDirectory.isDirectory()) {
          return { status: "error", message: "The selected location is not a usable directory." };
        }

        return { status: "selected", path: selectedPath };
      } catch (error) {
        console.error("[Electron] Unable to open download folder picker:", error);
        return { status: "error", message: "Unable to open or use the selected download directory." };
      }
    },
  );

  ipcMain.handle(
    "dialog:get-default-download-directory",
    async (event): Promise<string | null> => {
      if (!isTrustedSender(event)) {
        return null;
      }

      try {
        const downloadDirectory = app.getPath("downloads");
        const directory = await stat(downloadDirectory);

        if (!directory.isDirectory()) {
          return null;
        }

        await access(downloadDirectory, constants.R_OK | constants.W_OK | constants.X_OK);
        return downloadDirectory;
      } catch (error) {
        console.error("[Electron] Unable to resolve default download directory:", error);
        return null;
      }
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

const hasSingleInstanceLock = !qaProfileInitializationFailed && app.requestSingleInstanceLock();

if (qaProfileInitializationFailed) {
  // app.exit(1) was requested above. Do not request a lock or start the backend.
} else if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    focusMainWindow();
  });

  app.whenReady().then(async () => {
    configureSessionSecurity(session.defaultSession, isDevelopment);
    registerIPCHandlers();

    try {
      if (qaProfilePath) {
        verifyQaProfilePaths(app, qaProfilePath);
      }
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
