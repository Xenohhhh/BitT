
import type { Request, Response, NextFunction } from "express";
import { addTorrent, getAllTorrents, getTorrent, resumeTorrent, pauseTorrent, removeTorrent } from "../services/torrent.service.js";
import {
    BACKEND_INSTANCE_ID,
    getVersionedTorrentStatistics
} from "../services/statistics.service.js";
import { subscribeToTorrentStatistics } from "../services/statistics-stream.service.js";

export async function createTorrent(
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> {
    try {
        const torrent = await addTorrent(req.body);

        res.status(201).json({
            success: true,
            message: "Torrent added successfully",
            data: torrent
        });
    } catch (error) {
        next(error);
    }
}


export async function listTorrents(
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> {
    try {
        const snapshot = await getVersionedTorrentStatistics();

        res.status(200).json({
            success: true,
            count: snapshot.torrents.length,
            instanceId: snapshot.instanceId,
            version: snapshot.version,
            data: snapshot.torrents
        });
    } catch (error) {
        next(error);
    }
}


export async function getTorrentById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
        const id = req.params.id;

        if (typeof id !== "string" || id.trim().length === 0) {
            res.status(400).json({
                success: false,
                message: "Invalid torrent ID"
            });
            return;
        }

        const torrent = await getTorrent(id);
        res.status(200).json({
            success: true,
            data: torrent
        });
    } catch (error) {
        next(error)
    }
}

export async function resumeTorrentById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try{
        const id = req.params.id
        if(typeof id !== "string" || id.trim().length === 0){
            res.status(400).json({
                success: false,
                message: "Invalid torrent id"
            })
            return;
        }

        const torrent = await resumeTorrent(id);
        res.status(200).json({
            success:true,
            message: "Torrent resumed successfully",
            data: torrent
        })

    }catch(error){
        next(error)
    }
}

export async function pauseTorrentById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try{
        const id = req.params.id
        if(typeof id !== "string" || id.trim().length === 0){
            res.status(400).json({
                success: false,
                message: "Invalid torrent id"
            })
            return;
        }

        const torrent = await pauseTorrent(id);
        res.status(200).json({
            success:true,
            message: "Torrent paused successfully",
            data: torrent
        })

    }catch(error){
        next(error)
    }
}

export async function deleteTorrentById(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const id = req.params.id;

    if (typeof id !== "string" || id.trim().length === 0) {
      res.status(400).json({
        success: false,
        message: "Invalid torrent ID"
      });
      return;
    }

        const deleteDownloadedFiles = req.body?.deleteDownloadedFiles;
        if (
            deleteDownloadedFiles !== undefined &&
            typeof deleteDownloadedFiles !== "boolean"
        ) {
            res.status(400).json({
                success: false,
                message: "deleteDownloadedFiles must be a boolean"
            });
            return;
        }

        await removeTorrent(id, deleteDownloadedFiles === true);

    res.status(200).json({
      success: true,
            message: deleteDownloadedFiles === true
                ? "Torrent and owned downloaded files removed successfully"
                : "Torrent removed successfully; downloaded files were kept"
    });
  } catch (error) {
    next(error);
  }
}

export function streamTorrentStatistics(
    req: Request,
    res: Response
): void {
    res.status(200);

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");

    res.flushHeaders();

    res.write("retry: 3000\n\n");
    res.write(`event: session\ndata: ${JSON.stringify({ instanceId: BACKEND_INSTANCE_ID })}\n\n`);

    subscribeToTorrentStatistics(res);
}