import { app, BrowserWindow, session, ipcMain, dialog } from "electron";
import { configureSessionSecurity } from "./config/security";
import path from "node:path";

const DEV_SERVER_URL = "http://localhost:5173";
const DEV_SERVER_ORIGIN = new URL(DEV_SERVER_URL).origin;

let mainWindow: BrowserWindow | null = null;

function isTrustedURL(url: string): boolean {
  try {
    return new URL(url).origin === DEV_SERVER_ORIGIN;
  } catch {
    return false;
  }
}

function registerIPCHandlers(): void {
  ipcMain.handle(
    "dialog:open-torrent-file",
    async (event): Promise<string | null> => {
      // Verify that the request originates from our trusted frontend.
      const senderURL = event.senderFrame?.url;

      if (!senderURL || !isTrustedURL(senderURL)) {
        throw new Error("Unauthorized IPC request");
      }

      // Open the native torrent file picker.
      const result = await dialog.showOpenDialog({
        title: "Select a torrent file",
        properties: ["openFile"],
        filters: [
          {
            name: "BitTorrent files",
            extensions: ["torrent"],
          },
        ],
      });

      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }

      return result.filePaths[0];
    },
  );
}

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  if (!mainWindow.isVisible()) {
    mainWindow.show();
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

  window.webContents.setWindowOpenHandler(() => {
    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (!isTrustedURL(url)) {
      event.preventDefault();

      console.warn("Blocked navigation:", url);
    }
  });

  window.webContents.on("will-redirect", (event, url) => {
    if (!isTrustedURL(url)) {
      event.preventDefault();

      console.warn("Blocked redirect:", url);
    }
  });

  window.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();

    console.warn("Blocked unauthorized webview");
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    console.error("Renderer process terminated:", {
      reason: details.reason,
      exitCode: details.exitCode,
    });

    if (details.reason !== "clean-exit" && !window.isDestroyed()) {
      window.close();
    }
  });

  window.on("unresponsive", () => {
    console.warn("BitT renderer is unresponsive");
  });

  window.on("responsive", () => {
    console.info("BitT renderer is responsive again");
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  window.loadURL(DEV_SERVER_URL).catch((error) => {
    console.error("Failed to load BitT frontend:", error);
    app.quit();
  });
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    focusMainWindow();
  });

  app.whenReady().then(() => {
    configureSessionSecurity(session.defaultSession);
    registerIPCHandlers();
    createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
