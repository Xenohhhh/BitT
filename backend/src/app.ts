
import express from "express";
import torrentRoutes from "./routes/torrent.routes.js";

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
app.get("/health", (_req, res) => {
  res.status(200).json({
    success: true,
    service: "bitt-backend",
    status: "UP",
  });
});

app.use("/api/torrents", torrentRoutes);

export default app;