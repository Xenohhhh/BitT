
import { Router } from "express";
import { createTorrent, listTorrents, getTorrentById, resumeTorrentById, pauseTorrentById, deleteTorrentById, streamTorrentStatistics } from "../controllers/torrent.controller.js";

const router = Router();

router.post("/", createTorrent);
router.get("/", listTorrents);
router.get("/events", streamTorrentStatistics);
router.get("/:id", getTorrentById);
router.post("/:id/pause", pauseTorrentById);
router.post("/:id/resume", resumeTorrentById);
router.delete("/:id", deleteTorrentById);

export default router;
