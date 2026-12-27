
import express from "express";
import torrentRoutes from "./routes/torrent.routes.js";
import {
  isEngineInitialized,
  isEngineAvailable
} from "./engine/engine.client.js";

const app = express();

const ALLOWED_ORIGINS = new Set([
  "http://localhost:5173",
  "null",
]);

// Allow requests from the Electron frontend and Vite development server.
app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }

  if (req.method === "OPTIONS") {
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization",
    );

    return res.sendStatus(204);
  }

  next();
});

// Parse incoming JSON request bodies.
app.use(express.json());

// Backend health endpoint.
// Backend readiness endpoint.
app.get("/health", (_req, res) => {
  const engineAvailable = isEngineAvailable();
  const ready = isEngineInitialized() && engineAvailable;

  res.status(ready ? 200 : 503).json({
    success: ready,
    service: "bitt-backend",
    status: ready ? "UP" : "RECOVERING",
    engineAvailable,
    ready
  });
});

app.use("/api/torrents", torrentRoutes);

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) {
    return;
  }

  const serviceError =
    typeof error === "object" && error !== null && "statusCode" in error
      ? error as { statusCode?: unknown; message?: unknown }
      : null;
  const statusCode =
    typeof serviceError?.statusCode === "number" &&
    serviceError.statusCode >= 400 &&
    serviceError.statusCode <= 599
      ? serviceError.statusCode
      : 500;
  const message =
    typeof serviceError?.message === "string"
      ? serviceError.message
      : error instanceof Error
        ? error.message
        : "Internal server error";

  res.status(statusCode).json({ success: false, message });
});

export default app;