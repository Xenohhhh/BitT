import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const OWNER_MARKER = ".bitt-storage-owner";

export interface OwnedTorrentStorage {
  savePath: string;
  ownerToken: string;
  manifest: string;
}

function validateManifestPath(filePath: string): string[] {
  if (
    filePath.length === 0 ||
    filePath.includes("\0") ||
    filePath.includes("\\") ||
    filePath.includes(":") ||
    filePath.startsWith("/") ||
    path.posix.isAbsolute(filePath) ||
    path.win32.isAbsolute(filePath)
  ) {
    throw new Error("Unsafe torrent file path in manifest");
  }

  const segments = filePath.split("/");
  if (
    segments.some((segment) =>
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      /[<>:"|?*\x00-\x1f]/.test(segment) ||
      /[. ]$/.test(segment) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment)
    )
  ) {
    throw new Error("Unsafe torrent file path in manifest");
  }

  return segments;
}

export function serializeOwnedManifest(files: Array<{ path: string }>): string {
  const validatedPaths = files.map((file) => {
    if (typeof file.path !== "string") {
      throw new Error("Invalid torrent file manifest");
    }
    const segments = validateManifestPath(file.path);
    if (segments[0]?.toLowerCase() === OWNER_MARKER.toLowerCase()) {
      throw new Error("Torrent manifest conflicts with BitT's ownership marker");
    }
    return file.path;
  });

  const foldedPaths = validatedPaths.map((filePath) => filePath.toLowerCase());
  if (new Set(foldedPaths).size !== foldedPaths.length) {
    throw new Error("Duplicate torrent file path in manifest");
  }

  for (const filePath of foldedPaths) {
    if (foldedPaths.some((other) => other.startsWith(`${filePath}/`))) {
      throw new Error("Conflicting torrent file paths in manifest");
    }
  }

  return JSON.stringify(validatedPaths);
}

export async function createOwnedTorrentStorage(
  selectedDirectory: string,
  manifest: string,
): Promise<OwnedTorrentStorage> {
  const parent = path.resolve(selectedDirectory);
  try {
    const parentStat = await fs.stat(parent);
    if (!parentStat.isDirectory()) {
      throw new Error("Download destination is not a directory");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    await fs.mkdir(parent, { recursive: true });
  }
  const canonicalParent = await fs.realpath(parent);

  const savePath = path.join(canonicalParent, `BitT-${randomUUID()}`);
  await fs.mkdir(savePath, { recursive: false });

  const ownerToken = randomUUID();
  try {
    await fs.writeFile(path.join(savePath, OWNER_MARKER), ownerToken, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    await fs.rmdir(savePath).catch(() => undefined);
    throw error;
  }

  return { savePath, ownerToken, manifest };
}

async function assertOwner(
  rootPath: string,
  expectedToken: string,
): Promise<string> {
  const rootStat = await fs.lstat(rootPath);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Owned download directory is not a real directory");
  }

  const canonicalRoot = await fs.realpath(rootPath);
  if (path.resolve(canonicalRoot) !== path.resolve(rootPath)) {
    throw new Error("Owned download directory resolves unexpectedly");
  }

  const markerPath = path.join(canonicalRoot, OWNER_MARKER);
  const markerStat = await fs.lstat(markerPath);
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw new Error("Owned download directory marker is invalid");
  }

  const actualToken = await fs.readFile(markerPath, "utf8");
  if (actualToken !== expectedToken) {
    throw new Error("Owned download directory token does not match");
  }

  return canonicalRoot;
}

async function assertNoSymlinkParents(
  rootPath: string,
  segments: string[],
): Promise<string> {
  let current = rootPath;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    try {
      const currentStat = await fs.lstat(current);
      if (!currentStat.isDirectory() || currentStat.isSymbolicLink()) {
        throw new Error("Torrent file path contains a non-directory or link");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return path.join(rootPath, ...segments);
      }
      throw error;
    }
  }

  const fileName = segments[segments.length - 1];
  if (fileName === undefined) {
    throw new Error("Unsafe torrent file path in manifest");
  }

  return path.join(current, fileName);
}

export async function abandonOwnedTorrentStorage(
  savePath: string,
  ownerToken: string,
): Promise<void> {
  const rootPath = await assertOwner(path.resolve(savePath), ownerToken);
  const markerPath = path.join(rootPath, OWNER_MARKER);
  const remainingEntries = await fs.readdir(rootPath);
  if (remainingEntries.some((entry) => entry !== OWNER_MARKER)) {
    return;
  }

  await fs.unlink(markerPath);
  try {
    await fs.rmdir(rootPath);
  } catch (error) {
    await fs.writeFile(markerPath, ownerToken, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    }).catch(() => undefined);
    throw error;
  }
}

export async function deleteOwnedTorrentFiles(
  savePath: string,
  ownerToken: string,
  serializedManifest: string,
): Promise<void> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(serializedManifest);
  } catch {
    throw new Error("Stored torrent file manifest is invalid");
  }

  if (!Array.isArray(decoded) || decoded.some((item) => typeof item !== "string")) {
    throw new Error("Stored torrent file manifest is invalid");
  }

  const paths = decoded as string[];
  const segmentsList = paths.map(validateManifestPath);
  const foldedPaths = paths.map((filePath) => filePath.toLowerCase());
  if (new Set(foldedPaths).size !== foldedPaths.length) {
    throw new Error("Stored torrent file manifest contains duplicates");
  }
  for (const filePath of foldedPaths) {
    if (foldedPaths.some((other) => other.startsWith(`${filePath}/`))) {
      throw new Error("Stored torrent file manifest contains conflicting paths");
    }
  }
  if (segmentsList.some((segments) => segments[0]?.toLowerCase() === OWNER_MARKER.toLowerCase())) {
    throw new Error("Stored torrent file manifest conflicts with BitT's ownership marker");
  }

  const rootPath = await assertOwner(path.resolve(savePath), ownerToken);

  // Validate every entry before unlinking any file, preventing malformed or
  // externally redirected paths from causing partial destructive operations.
  const targets: Array<{ filePath: string; segments: string[] }> = [];
  for (const segments of segmentsList) {
    const filePath = await assertNoSymlinkParents(rootPath, segments);
    const relative = path.relative(rootPath, filePath);
    if (relative === "" || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("Torrent file path escapes its owned directory");
    }

    try {
      const targetStat = await fs.lstat(filePath);
      if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
        throw new Error("Torrent manifest entry is not a regular file");
      }
      if (!targetStat.isFile()) {
        throw new Error("Torrent manifest entry is not a regular file");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    targets.push({ filePath, segments });
  }

  for (const target of targets) {
    try {
      await assertNoSymlinkParents(
        rootPath,
        target.segments,
      );
      const targetStat = await fs.lstat(target.filePath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error("Torrent manifest entry changed during deletion");
      }
      await fs.unlink(target.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  // Remove only empty directories referenced by the manifest, then the owner
  // marker. Never recursively remove the per-torrent directory or its contents.
  const directories = new Set<string>();
  for (const { segments } of targets) {
    for (let count = segments.length - 1; count > 0; count -= 1) {
      directories.add(path.join(rootPath, ...segments.slice(0, count)));
    }
  }
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
    await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "EEXIST") {
        throw error;
      }
    });
  }

  const markerPath = path.join(rootPath, OWNER_MARKER);
  const remainingEntries = await fs.readdir(rootPath);
  if (remainingEntries.some((entry) => entry !== OWNER_MARKER)) {
    // Preserve user-created or otherwise unrelated files and keep ownership
    // verifiable for the isolated folder even though the torrent row is gone.
    return;
  }

  await fs.unlink(markerPath);
  try {
    await fs.rmdir(rootPath);
  } catch (error) {
    // If the directory could not be removed (e.g. transient sharing violation),
    // restore the marker so a later retry can still prove ownership.
    await fs.writeFile(markerPath, ownerToken, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    }).catch(() => undefined);
    throw error;
  }
}
