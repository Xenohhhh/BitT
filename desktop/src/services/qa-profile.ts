import fs from "node:fs";
import path from "node:path";

const ARG_PREFIX = "--bitt-qa-profile=";
const PROFILE_MARKER = ".bitt-qa-profile";
const MARKER_CONTENT = "BitT dedicated QA profile v1\n";

type ElectronPathApp = {
  getPath(name: "userData" | "appData" | "sessionData"): string;
  setPath(name: "userData" | "sessionData", value: string): void;
};

function normalizedForCompare(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function overlaps(left: string, right: string): boolean {
  const a = normalizedForCompare(left);
  const b = normalizedForCompare(right);
  const relative = path.relative(a, b);
  const reverse = path.relative(b, a);
  return (
    relative === "" ||
    reverse === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) ||
    (!reverse.startsWith(`..${path.sep}`) && reverse !== ".." && !path.isAbsolute(reverse))
  );
}

function assertNoSymlinkComponents(target: string): void {
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  const components = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;

  for (const component of components) {
    current = path.join(current, component);
    let info: fs.Stats;
    try {
      info = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new Error(`QA profile path component is unavailable (${current}): ${code ?? "filesystem error"}`);
    }
    if (info.isSymbolicLink()) {
      throw new Error(`QA profile path must not contain a symbolic link or junction: ${current}`);
    }
  }
}

function validateProfileDirectory(profilePath: string): void {
  assertNoSymlinkComponents(profilePath);
  const profileInfo = fs.lstatSync(profilePath);
  if (!profileInfo.isDirectory() || profileInfo.isSymbolicLink()) {
    throw new Error("QA profile path must be an existing ordinary directory");
  }

  const markerPath = path.join(profilePath, PROFILE_MARKER);
  const entries = fs.readdirSync(profilePath);
  if (!entries.includes(PROFILE_MARKER)) {
    if (entries.length !== 0) {
      throw new Error("QA profile directory is not empty and has no BitT QA ownership marker");
    }
    fs.writeFileSync(markerPath, MARKER_CONTENT, { flag: "wx" });
  } else {
    const markerInfo = fs.lstatSync(markerPath);
    if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || fs.readFileSync(markerPath, "utf8") !== MARKER_CONTENT) {
      throw new Error("QA profile ownership marker is invalid");
    }
  }

  for (const childName of ["data", "session-data"]) {
    const childPath = path.join(profilePath, childName);
    try {
      const childInfo = fs.lstatSync(childPath);
      if (!childInfo.isDirectory() || childInfo.isSymbolicLink()) {
        throw new Error(`QA profile ${childName} path must be an ordinary directory`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function resolveBackendDataDirectory(options: {
  isPackaged: boolean;
  userDataPath: string;
  developmentDataPath: string;
  qaDataDirectory?: string;
  qaProfilePath?: string;
}): string {
  if (options.qaProfilePath) return path.join(options.qaProfilePath, "data");
  if (options.isPackaged) return path.join(options.userDataPath, "data");
  return options.qaDataDirectory
    ? path.resolve(options.qaDataDirectory)
    : options.developmentDataPath;
}

export function configureQaProfile(
  app: ElectronPathApp,
  args: readonly string[],
  additionalProtectedPaths: readonly string[] = [],
): string | undefined {
  const profileArgs = args.filter(
    (arg) => arg === "--bitt-qa-profile" || arg.startsWith(ARG_PREFIX),
  );
  if (profileArgs.length === 0) return undefined;
  if (profileArgs.length !== 1) throw new Error("Specify --bitt-qa-profile only once");
  if (profileArgs[0] === "--bitt-qa-profile") {
    throw new Error("Use --bitt-qa-profile=<absolute-path>");
  }

  const requestedPath = profileArgs[0].slice(ARG_PREFIX.length);
  if (!requestedPath || !path.isAbsolute(requestedPath)) {
    throw new Error("--bitt-qa-profile requires an absolute directory path");
  }
  const profilePath = path.resolve(requestedPath);
  if (normalizedForCompare(profilePath) === normalizedForCompare(path.parse(profilePath).root)) {
    throw new Error("A filesystem root cannot be used as a QA profile");
  }

  const protectedPaths = [app.getPath("userData"), app.getPath("appData"), ...additionalProtectedPaths];
  if (protectedPaths.some((protectedPath) => overlaps(profilePath, protectedPath))) {
    throw new Error("QA profile must not overlap a normal application or development data directory");
  }

  validateProfileDirectory(profilePath);
  const sessionDataPath = path.join(profilePath, "session-data");
  fs.mkdirSync(sessionDataPath, { recursive: true });
  app.setPath("userData", profilePath);
  app.setPath("sessionData", sessionDataPath);

  if (
    normalizedForCompare(app.getPath("userData")) !== normalizedForCompare(profilePath) ||
    normalizedForCompare(app.getPath("sessionData")) !== normalizedForCompare(sessionDataPath)
  ) {
    throw new Error("Electron did not resolve the requested isolated QA profile paths");
  }

  return profilePath;
}

export function verifyQaProfilePaths(app: ElectronPathApp, profilePath: string): void {
  const expectedSessionPath = path.join(profilePath, "session-data");
  if (
    normalizedForCompare(app.getPath("userData")) !== normalizedForCompare(profilePath) ||
    normalizedForCompare(app.getPath("sessionData")) !== normalizedForCompare(expectedSessionPath)
  ) {
    throw new Error("Resolved Electron paths no longer match the isolated QA profile");
  }
}
