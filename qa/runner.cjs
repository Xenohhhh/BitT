const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const http = require('node:http');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const selected = String(option('--suite', 'Full')).toLowerCase();
const soakMinutes = Number(option('--soak-minutes', '10'));
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
const artifactRoot = path.join(__dirname, 'artifacts', runId);
fs.mkdirSync(artifactRoot, { recursive: true });

const report = {
  schemaVersion: 1,
  runId,
  suite: selected,
  startedAt: new Date().toISOString(),
  tests: [],
};
let activeApp;
report.cleanupFailures = [];

function record(id, description, status, started, expected, observed, assertions = [], extra = {}) {
  const logs = activeApp ? {
    electron: path.join(activeApp.work, 'electron.log'),
    ...(activeApp.vite ? { vite: path.join(activeApp.work, 'vite.log') } : {}),
  } : {};
  report.tests.push({ id, description, status, durationMs: Date.now() - started,
    expected, observed, assertions, ...(Object.keys(logs).length ? { logs } : {}), ...extra });
}
function assert(condition, message) { if (!condition) throw new Error(message); }
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function withTimeout(operation, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs} ms`)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
const processSnapshotCommand = `Get-CimInstance Win32_Process | ForEach-Object {
  [pscustomobject]@{
    ProcessId = [int]$_.ProcessId
    ParentProcessId = [int]$_.ParentProcessId
    Name = $_.Name
    ExecutablePath = $_.ExecutablePath
    CommandLine = $_.CommandLine
    Created = $_.CreationDate.ToUniversalTime().ToString('o')
  }
} | ConvertTo-Json -Compress`;
function processSnapshot(timeoutMs = 5000) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', processSnapshotCommand], {
    encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error(`Could not inspect process identities: ${result.error?.message || result.stderr}`);
  return parseProcessSnapshot(result.stdout);
}
function parseProcessSnapshot(stdout) {
  const parsed = JSON.parse(stdout || '[]');
  const values = Array.isArray(parsed) ? parsed : [parsed];
  return values.map(p => ({
    pid: Number(p.ProcessId), parent: Number(p.ParentProcessId), name: p.Name,
    image: p.ExecutablePath || '', commandLine: p.CommandLine || '', created: p.Created || '',
  }));
}
function processSnapshotAsync(timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', processSnapshotCommand], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`Process identity snapshot exceeded ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish(new Error(`Could not inspect process identities: ${error.message}`)));
    child.on('close', code => {
      if (code !== 0) return finish(new Error(`Could not inspect process identities: ${stderr.trim() || `PowerShell exited ${code}`}`));
      try { finish(null, parseProcessSnapshot(stdout)); }
      catch (error) { finish(new Error(`Could not parse process identities: ${error.message}`)); }
    });
  });
}
function identityKey(p) {
  return `${p.pid}|${p.created}|${path.resolve(p.image || '').toLowerCase()}`;
}
function sameIdentity(a, b) {
  return Boolean(a && b && a.pid === b.pid && a.created === b.created &&
    path.resolve(a.image || '').toLowerCase() === path.resolve(b.image || '').toLowerCase());
}
function addIdentity(app, processInfo) {
  if (!processInfo?.pid || !processInfo.created || !processInfo.image) return false;
  app.ownedIdentities.set(identityKey(processInfo), processInfo);
  return true;
}
function refreshOwnedProcesses(app, snapshot = null) {
  const list = snapshot || processSnapshot();
  const byPid = new Map(list.map(p => [p.pid, p]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of list) {
      const parent = byPid.get(candidate.parent);
      if (!parent) continue;
      const parentIsOwned = [...app.ownedIdentities.values()].some(identity => sameIdentity(identity, parent));
      if (!parentIsOwned || !candidate.created || !parent.created || candidate.created < parent.created) continue;
      const key = identityKey(candidate);
      if (!app.ownedIdentities.has(key)) {
        if (addIdentity(app, candidate)) changed = true;
      }
    }
  }
  const live = [];
  const reused = [];
  for (const identity of app.ownedIdentities.values()) {
    const current = byPid.get(identity.pid);
    if (sameIdentity(current, identity)) live.push(identity);
    else if (current) reused.push({ tracked: identity, current: { pid: current.pid, image: current.image, created: current.created } });
  }
  return { list, live, reused };
}
async function refreshOwnedProcessesAsync(app, snapshot = null) {
  return refreshOwnedProcesses(app, snapshot || await processSnapshotAsync());
}
function currentOwnedIdentity(app, pid, snapshot = null) {
  const current = refreshOwnedProcesses(app, snapshot);
  return current.live.find(identity => identity.pid === Number(pid)) || null;
}
async function currentOwnedIdentityAsync(app, pid, snapshot = null) {
  const current = await refreshOwnedProcessesAsync(app, snapshot);
  return current.live.find(identity => identity.pid === Number(pid)) || null;
}
async function terminateOwnedSubtree(app, rootIdentity, reason) {
  const state = await refreshOwnedProcessesAsync(app);
  assert(state.live.some(identity => sameIdentity(identity, rootIdentity)), `Refusing to terminate untracked or exited root PID ${rootIdentity?.pid}`);
  const byPid = new Map(state.list.map(p => [p.pid, p]));
  const subtree = new Map([[rootIdentity.pid, rootIdentity]]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const identity of state.live) {
      if (subtree.has(identity.pid)) continue;
      const processInfo = byPid.get(identity.pid);
      const parent = processInfo && byPid.get(processInfo.parent);
      if (parent && subtree.has(parent.pid) && sameIdentity(subtree.get(parent.pid), parent)) {
        subtree.set(identity.pid, identity);
        changed = true;
      }
    }
  }
  const depth = identity => {
    let value = 0; let current = byPid.get(identity.pid); const seen = new Set([identity.pid]);
    while (current?.parent && !seen.has(current.parent)) {
      const parent = byPid.get(current.parent);
      if (!parent || ![...subtree.values()].some(owned => sameIdentity(owned, parent))) break;
      value++; seen.add(parent.pid); current = parent;
    }
    return value;
  };
  const ordered = [...subtree.values()].sort((a, b) => depth(b) - depth(a));
  for (const identity of ordered) await terminateOwnedIdentity(app, identity, reason);
  return ordered.map(identity => identity.pid);
}
function cleanShutdown(result) {
  return Boolean(result?.exitedGracefully && !result.wasAlreadyExited &&
    !result.shutdownMarkerPresent && result.remaining?.length === 0 &&
    result.cleanupFailures?.length === 0);
}
function listeningPid(port) {
  const command = `$c=Get-NetTCPConnection -State Listen -LocalPort ${Number(port)} -ErrorAction SilentlyContinue; if ($c) { $c | Select-Object -ExpandProperty OwningProcess -Unique | ConvertTo-Json -Compress }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (result.status !== 0 || !result.stdout.trim()) return [];
  const parsed = JSON.parse(result.stdout);
  return (Array.isArray(parsed) ? parsed : [parsed]).map(Number);
}
function freePort(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
function existingProjectVite() {
  const escapedRoot = root.replace(/'/g, "''");
  const command = `$root='${escapedRoot}'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($root) -and $_.CommandLine.Contains('vite') } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  const parsed = JSON.parse(result.stdout);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.map(p => ({ pid: Number(p.ProcessId), commandLine: p.CommandLine }))[0] || null;
}
async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try { last = await withTimeout(predicate, Math.min(5000, timeoutMs), `${label} poll`); if (last) return last; } catch (error) { last = error.message; }
    await delay(Math.max(1, Math.min(250, timeoutMs - (Date.now() - start))));
  }
  throw new Error(`Timed out waiting for ${label}${last ? `; last observation: ${last}` : ''}`);
}
function logChild(child, file) {
  const stream = fs.createWriteStream(file, { flags: 'a' });
  child.qaSpawnError = null;
  child.on('error', error => { child.qaSpawnError = error; });
  child.stdout?.pipe(stream);
  child.stderr?.pipe(stream);
  child.on('exit', (code, signal) => stream.write(`\n[exit code=${code} signal=${signal}]\n`));
}
async function terminateOwnedIdentity(app, identity, reason) {
  if (!identity || !app.ownedIdentities.has(identityKey(identity))) {
    throw new Error(`Refusing to terminate untracked PID ${identity?.pid ?? 'unknown'}`);
  }
  const current = await currentOwnedIdentityAsync(app, identity.pid);
  if (!current) return { alreadyExited: true, pid: identity.pid };
  if (!sameIdentity(current, identity)) throw new Error(`PID ${identity.pid} identity changed; refusing termination`);
  const escapedImage = identity.image.replace(/'/g, "''");
  const escapedCreated = identity.created.replace(/'/g, "''");
  const command = `$p=Get-Process -Id ${identity.pid} -ErrorAction SilentlyContinue; if(-not $p){exit 0}; try { $created=$p.StartTime.ToUniversalTime(); $expected=[datetime]::Parse('${escapedCreated}').ToUniversalTime(); if([math]::Abs(($created-$expected).TotalSeconds) -gt 2 -or $p.Path -ine '${escapedImage}') { exit 3 }; $p.Kill(); [void]$p.WaitForExit(2500) } catch { Write-Error $_; exit 1 }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  if (result.error) throw new Error(`Could not terminate owned PID ${identity.pid} (${reason}): ${result.error.message}`);
  if (result.status === 3 && await currentOwnedIdentityAsync(app, identity.pid)) {
    throw new Error(`PID ${identity.pid} identity changed during termination; refusing to kill the replacement process`);
  }
  if (result.status !== 0 && await currentOwnedIdentityAsync(app, identity.pid)) {
    throw new Error(`Could not terminate owned PID ${identity.pid} (${reason}); process-handle termination exited ${result.status}: ${(result.stderr || result.stdout || '').trim()}`);
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!await currentOwnedIdentityAsync(app, identity.pid)) return { alreadyExited: false, pid: identity.pid, reason };
    await delay(150);
  }
  throw new Error(`Owned PID ${identity.pid} survived termination request (${reason})`);
}
async function startApp(label, existingData = null) {
  const work = path.join(artifactRoot, label);
  const data = existingData || path.join(work, 'isolated-data');
  const fixture = path.join(work, 'fixtures');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(fixture, { recursive: true });
  const app = {
    label, work, data, fixture, vite: null, reusedVite: false, electron: null,
    debugPort: null, browser: null, page: null, cleanups: [],
    ownedIdentities: new Map(), ownedPorts: new Set(), cleanupFailures: [], stopPromise: null,
    trackingTimer: null, trackingBusy: false, trackingError: null, trackingErrorStreak: 0, trackingPromise: null, stopped: false,
  };
  activeApp = app;
  try {
    for (const port of [3000, 5000]) {
      assert(await withTimeout(() => freePort(port), 2000, `port ${port} preflight`), `Port ${port} is already occupied. Nothing was terminated.`);
    }
    const existingVite = existingProjectVite();
    if (existingVite) {
      const response = await fetch('http://localhost:5173', { signal: AbortSignal.timeout(1500) });
      assert(response.ok, `Existing project Vite PID ${existingVite.pid} is not serving successfully on port 5173`);
      app.reusedVite = true;
    } else {
      assert(await withTimeout(() => freePort(5173), 2000, 'port 5173 preflight'), 'Port 5173 is occupied by an unrelated process. Nothing was terminated.');
      app.vite = spawn(process.execPath, [path.join(root, 'frontend/node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', '5173', '--strictPort'], {
        cwd: path.join(root, 'frontend'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      logChild(app.vite, path.join(work, 'vite.log'));
      const viteIdentity = await waitFor(() => {
        const processInfo = processSnapshot().find(p => p.pid === app.vite.pid);
        if (processInfo) { addIdentity(app, processInfo); return processInfo; }
        return false;
      }, 5000, 'owned Vite process identity');
      assert(viteIdentity.image.toLowerCase() === process.execPath.toLowerCase(), 'Launched Vite PID did not match the expected Node executable');
      await waitFor(async () => { try { return (await fetch('http://127.0.0.1:5173', { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } }, 15000, 'Vite dev server');
      app.ownedPorts.add(5173);
    }
    const electronExe = path.join(root, 'desktop/node_modules/electron/dist/electron.exe');
    app.debugPort = await withTimeout(getFreeEphemeralPort, 2000, 'Electron debugging-port allocation');
    const engineExecutable = path.join(root, 'engine/build-vcpkg2/Release/tcp_server.exe');
    assert(fs.existsSync(engineExecutable), 'Required QA engine executable is missing');
    const electronEnv = {
      ...process.env,
      BITT_QA_DATA_DIR: data,
    };
    delete electronEnv.ELECTRON_RUN_AS_NODE;
    app.electron = spawn(electronExe, ['.', `--remote-debugging-port=${app.debugPort}`], {
      cwd: path.join(root, 'desktop'), windowsHide: true,
      env: electronEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    logChild(app.electron, path.join(work, 'electron.log'));
    const electronIdentity = await waitFor(() => {
      const processInfo = processSnapshot().find(p => p.pid === app.electron.pid);
      if (processInfo) { addIdentity(app, processInfo); return processInfo; }
      return false;
    }, 5000, 'owned Electron process identity');
    assert(path.resolve(electronIdentity.image).toLowerCase() === path.resolve(electronExe).toLowerCase(), 'Launched Electron PID did not match the expected executable');
    app.trackingTimer = setInterval(() => {
      if (app.trackingBusy || app.stopped) return;
      app.trackingBusy = true;
      app.trackingPromise = processSnapshotAsync()
        .then(snapshot => {
          refreshOwnedProcesses(app, snapshot);
          app.trackingError = null;
          app.trackingErrorStreak = 0;
        })
        .catch(error => {
          app.trackingError = error.message;
          app.trackingErrorStreak++;
        })
        .finally(() => { app.trackingBusy = false; });
    }, 1000);
    const backend = await waitFor(async () => {
      const response = await fetch('http://127.0.0.1:3000/health', { signal: AbortSignal.timeout(3000) });
      if (!response.ok) return false;
      const body = await response.json();
      return body.status === 'UP' && body.ready && body.engineAvailable ? body : false;
    }, 35000, 'backend and engine readiness');
    const playwright = require(path.join(root, 'frontend/node_modules/playwright'));
    app.browser = await withTimeout(() => playwright.chromium.connectOverCDP(`http://127.0.0.1:${app.debugPort}`, { timeout: 30000 }), 35000, 'Electron CDP connection');
    app.page = await waitFor(async () => app.browser.contexts()[0]?.pages()[0] || false, 10000, 'Electron renderer page');
    await waitFor(async () => app.page.getByRole('heading', { name: 'BitT', exact: true }).isVisible(), 10000, 'BitT frontend heading');
    const processList = processSnapshot();
    refreshOwnedProcesses(app, processList);
    const backendPid = listeningPid(3000)[0];
    const enginePid = listeningPid(5000)[0];
    const backendIdentity = backendPid && currentOwnedIdentity(app, backendPid, processList);
    const engineIdentity = enginePid && currentOwnedIdentity(app, enginePid, processList);
    assert(backendIdentity, `Backend PID ${backendPid} is not a tracked descendant of launched Electron PID ${app.electron.pid}`);
    assert(engineIdentity, `Engine PID ${enginePid} is not a tracked descendant of launched Electron PID ${app.electron.pid}`);
    app.ownedPorts.add(3000); app.ownedPorts.add(5000);
    app.backend = backend;
    app.backendPid = backendPid;
    app.enginePid = enginePid;
    return app;
  } catch (error) {
    await stopApp(app, { startupFailure: true });
    throw error;
  }
}
async function getFreeEphemeralPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}
async function stopApp(app, { startupFailure = false } = {}) {
  if (!app) return { remaining: [], cleanupFailures: [], exitedGracefully: true };
  if (app.stopPromise) return app.stopPromise;
  app.stopPromise = (async () => {
    const failures = app.cleanupFailures ||= [];
    const addFailure = (phase, error) => {
      const message = `${phase}: ${error?.message || error}`;
      failures.push(message);
      report.cleanupFailures.push({ app: app.label, phase, message });
    };
    app.stopped = true;
    clearInterval(app.trackingTimer);
    if (app.trackingPromise) {
      try { await withTimeout(() => app.trackingPromise, 6000, 'final in-flight process snapshot'); }
      catch (error) { addFailure('process identity tracking', error); }
    }
    for (const cleanup of app.cleanups || []) {
      try { await withTimeout(cleanup, 3000, 'local fixture server cleanup'); }
      catch (error) { addFailure('fixture cleanup', error); }
    }

    const wasAlreadyExited = !app.electron || app.electron.qaSpawnError || app.electron.exitCode !== null || app.electron.signalCode !== null;
    if (app.electron && !wasAlreadyExited && !startupFailure) {
      if (app.page) {
        try { await withTimeout(() => app.page.close(), 5000, 'renderer close'); }
        catch (error) { addFailure('renderer close', error); }
      }
      if (app.browser) {
        try { await withTimeout(() => app.browser.close(), 5000, 'CDP detach'); }
        catch (error) { addFailure('CDP detach', error); }
      }
      const electronDeadline = Date.now() + 65000;
      while (Date.now() < electronDeadline && !app.electron.qaSpawnError && app.electron.exitCode === null && app.electron.signalCode === null) {
        try { await refreshOwnedProcessesAsync(app); }
        catch (error) { app.trackingErrors ||= []; app.trackingErrors.push(error.message); }
        await delay(Math.max(1, Math.min(500, electronDeadline - Date.now())));
      }
    }

    const electronExitCode = app.electron?.exitCode ?? null;
    const electronSignal = app.electron?.signalCode ?? null;
    const exitedGracefully = Boolean(app.electron && !wasAlreadyExited && electronExitCode === 0 && electronSignal === null);
    if (app.trackingErrorStreak >= 3) {
      addFailure('process identity tracking', new Error(`${app.trackingErrorStreak} consecutive snapshots failed; last error: ${app.trackingError}`));
    }

    const cleanupDeadline = Date.now() + 30000;
    while (Date.now() < cleanupDeadline) {
      let live;
      try { live = (await refreshOwnedProcessesAsync(app)).live; }
      catch (error) { addFailure('final process snapshot', error); break; }
      if (!live.length) break;
      let snapshot;
      try { snapshot = await processSnapshotAsync(); }
      catch (error) { addFailure('cleanup process snapshot', error); break; }
      const byPid = new Map(snapshot.map(p => [p.pid, p]));
      const depth = identity => {
        let d = 0; let parentPid = byPid.get(identity.pid)?.parent; const seen = new Set([identity.pid]);
        while (parentPid && !seen.has(parentPid)) {
          const parent = byPid.get(parentPid);
          const ownedParent = parent && live.find(candidate => sameIdentity(candidate, parent));
          if (!ownedParent) break;
          d++; seen.add(parentPid); parentPid = parent.parent;
        }
        return d;
      };
      live.sort((a, b) => depth(b) - depth(a));
      for (const identity of live) {
        try { await terminateOwnedIdentity(app, identity, startupFailure ? 'partial startup cleanup' : 'shutdown cleanup'); }
        catch (error) { addFailure(`terminate PID ${identity.pid}`, error); }
        if (Date.now() >= cleanupDeadline) break;
      }
      await delay(250);
    }

    let finalState = { live: [], reused: [] };
    try { finalState = await refreshOwnedProcessesAsync(app); }
    catch (error) { addFailure('final owned-process verification', error); }
    const remaining = finalState.live.map(p => ({ pid: p.pid, image: p.image, created: p.created }));
    const reusedPids = finalState.reused.map(item => item.tracked.pid);
    if (remaining.length) addFailure('owned processes remain', new Error(JSON.stringify(remaining)));
    for (const mismatch of reusedPids) {
      // The original process is gone; a reused PID is never treated as owned or terminated.
      void mismatch;
    }
    for (const port of app.ownedPorts) {
      try { assert(await withTimeout(() => freePort(port), 2000, `port ${port} release check`), `Port ${port} remains occupied after owned-process cleanup`); }
      catch (error) { addFailure('port release', error); }
    }
    const marker = path.join(app.data, 'resume-data', 'engine-running.marker');
    const markerPresent = fs.existsSync(marker);
    if (exitedGracefully && markerPresent) addFailure('shutdown marker', new Error('Marker remained after graceful engine teardown'));
    if (activeApp === app) activeApp = undefined;
    return { remaining, reusedPids, cleanupFailures: [...failures], exitedGracefully, wasAlreadyExited, electronExitCode, electronSignal, shutdownMarkerPresent: markerPresent };
  })();
  return app.stopPromise;
}

function bencode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  if (typeof value === 'string') return bencode(Buffer.from(value));
  if (Number.isSafeInteger(value)) return Buffer.from(`i${value}e`);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([Buffer.from('d'), ...keys.flatMap(k => [bencode(k), bencode(value[k])]), Buffer.from('e')]);
}
function createFixture(dir, name, webSeedUrl = null) {
  const payload = Buffer.alloc(384 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + (i >>> 8) * 17) & 255;
  const pieceLength = 64 * 1024;
  const pieces = [];
  for (let offset = 0; offset < payload.length; offset += pieceLength) pieces.push(crypto.createHash('sha1').update(payload.subarray(offset, offset + pieceLength)).digest());
  const info = { length: payload.length, name, 'piece length': pieceLength, pieces: Buffer.concat(pieces) };
  const infoHash = crypto.createHash('sha1').update(bencode(info)).digest('hex');
  const torrent = bencode(webSeedUrl ? { info, 'url-list': webSeedUrl } : { info });
  fs.writeFileSync(path.join(dir, `${name}.torrent`), torrent);
  return { torrentPath: path.join(dir, `${name}.torrent`), payload, name, infoHash };
}
function createMultiFileSource() {
  const name = 'QA Multi File Release';
  const files = [
    { path: ['disc one', 'nested folder', 'alpha payload.bin'], size: 73 * 1024 + 17, seed: 19 },
    { path: ['disc two', 'deeply nested', 'beta payload with spaces.dat'], size: 91 * 1024 + 31, seed: 83 },
    { path: ['notes folder', 'gamma notes.txt'], size: 13 * 1024 + 9, seed: 157 },
  ].map(file => {
    const payload = Buffer.alloc(file.size);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + file.seed) & 255;
    return { ...file, payload };
  });
  return { name, files };
}
function createMultiFileFixture(dir, source, webSeedUrl) {
  const pieceLength = 64 * 1024;
  const payload = Buffer.concat(source.files.map(file => file.payload));
  const pieces = [];
  for (let offset = 0; offset < payload.length; offset += pieceLength) {
    pieces.push(crypto.createHash('sha1').update(payload.subarray(offset, offset + pieceLength)).digest());
  }
  const info = {
    files: source.files.map(file => ({ length: file.payload.length, path: file.path })),
    name: source.name,
    'piece length': pieceLength,
    pieces: Buffer.concat(pieces),
  };
  const infoHash = crypto.createHash('sha1').update(bencode(info)).digest('hex');
  const torrentPath = path.join(dir, 'qa-multifile.torrent');
  fs.writeFileSync(torrentPath, bencode({ info, 'url-list': webSeedUrl }));
  return { torrentPath, infoHash };
}
async function startLocalMultiFileWebSeed(source) {
  const files = new Map(source.files.map(file => [file.path.join('/'), file.payload]));
  let requests = 0;
  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname).replace(/^\/+/, ''); }
    catch { res.writeHead(400); res.end('bad path'); return; }
    const relativePath = [...files.keys()].find(filePath => pathname === filePath || pathname.endsWith(`/${filePath}`));
    const payload = relativePath && files.get(relativePath);
    if (!payload) { res.writeHead(404); res.end('not found'); return; }
    requests++;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), payload.length - 1) : payload.length - 1;
      if (start > end || start >= payload.length) { res.writeHead(416); res.end(); return; }
      res.writeHead(206, {
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        'content-type': 'application/octet-stream',
        'accept-ranges': 'bytes',
      });
      res.end(payload.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' });
    res.end(payload);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}/`, get requests() { return requests; }, close: () => new Promise(resolve => server.close(resolve)) };
}
async function startLocalWebSeed(payload, name) {
  let requests = 0;
  let closePromise = null;
  const server = http.createServer((req, res) => {
    if (req.url === `/${encodeURIComponent(name)}`) {
      requests++;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), payload.length - 1) : payload.length - 1;
        if (start > end || start >= payload.length) { res.writeHead(416); res.end(); return; }
        const body = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'content-length': body.length,
          'content-range': `bytes ${start}-${end}/${payload.length}`,
          'content-type': 'application/octet-stream',
          'accept-ranges': 'bytes',
        });
        res.end(body);
      } else {
        res.writeHead(200, { 'content-length': payload.length, 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' });
        res.end(payload);
      }
    } else { res.writeHead(404); res.end('not found'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    get requests() { return requests; },
    close: () => {
      if (!closePromise) closePromise = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      return closePromise;
    },
  };
}
async function request(pathname, options = {}) {
  const response = await fetch(`http://127.0.0.1:3000${pathname}`, { ...options, signal: AbortSignal.timeout(5000) });
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}
async function expectTest(id, description, expected, action) {
  const started = Date.now();
  try {
    const result = await action();
    record(id, description, 'PASS', started, expected, result.observed ?? result, result.assertions ?? [], result.extra ?? {});
    return result;
  } catch (error) {
    record(id, description, 'FAIL', started, expected, error.message, [error.stack], { evidence: activeApp?.work });
    throw error;
  }
}
async function suiteQuick() {
  const app = await startApp('quick');
  await expectTest('startup.health', 'Real Electron development launch starts backend and engine and renders the frontend',
    'Health ready; Electron page title loaded; backend/engine descendants belong to this Electron process', async () => {
      const sse = await fetch('http://127.0.0.1:3000/api/torrents/events', { signal: AbortSignal.timeout(3000) });
      assert(sse.ok && sse.headers.get('content-type')?.includes('text/event-stream'), 'SSE endpoint did not return event-stream');
      const reader = sse.body.getReader(); const first = await reader.read(); await reader.cancel();
      const text = Buffer.from(first.value || []).toString();
      assert(text.includes('event: session'), 'SSE did not publish its session event');
      const health = await (await fetch('http://127.0.0.1:3000/health', { signal: AbortSignal.timeout(3000) })).json();
      assert(health.ready && health.status === 'UP', 'Backend health/readiness was not UP');
      return { observed: { health, electronPid: app.electron.pid, backendPid: app.backendPid, enginePid: app.enginePid, pageTitle: await app.page.title(), sse: text.trim() }, assertions: ['health.ready', 'health.engineAvailable', 'SSE session event', 'frontend title', 'owned process tree'] };
    });
  const stopStarted = Date.now();
  const stop = await stopApp(app);
  record('shutdown.graceful', 'Close Electron and verify backend, engine, Vite and listening ports terminate', cleanShutdown(stop) ? 'PASS' : 'FAIL', stopStarted, 'Graceful Electron exit, all owned identities gone, ports released and marker absent', stop, ['Electron close requested', 'owned identities checked after parent exit', 'ports released', 'marker absent after engine teardown'], { pids: [app.electron.pid, app.backendPid, app.enginePid] });
}
async function suiteLifecycle() {
  const app = await startApp('lifecycle');
  let originalTorrentId;
  let expectedFixtureSize;
  await expectTest('torrent.lifecycle', 'Add deterministic local torrent, verify complete payload, duplicate rejection, state controls and API visibility',
    'Torrent is recognized as seeding after its exact payload is placed in BitT-owned storage', async () => {
      const payloadFixture = createFixture(app.fixture, 'qa-payload.bin');
      const webSeed = await startLocalWebSeed(payloadFixture.payload, payloadFixture.name);
      app.cleanups.push(webSeed.close);
      const fixture = createFixture(app.fixture, payloadFixture.name, webSeed.url);
      const added = await request('/api/torrents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ torrentPath: fixture.torrentPath, savePath: path.join(app.fixture, 'downloads') }) });
      assert(added.status === 201 && added.body.success, `Add failed: ${JSON.stringify(added.body)}`);
      const id = added.body.data.id;
      originalTorrentId = id;
      expectedFixtureSize = fixture.payload.length;
      const ownedRoot = path.join(path.join(app.fixture, 'downloads'), fs.readdirSync(path.join(app.fixture, 'downloads')).find(n => n.startsWith('BitT-')) || '');
      assert(fs.existsSync(ownedRoot), 'BitT-owned storage directory not created');
      const hashExpected = crypto.createHash('sha256').update(fixture.payload).digest('hex');
      const duplicate = await request('/api/torrents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ torrentPath: fixture.torrentPath, savePath: path.join(app.fixture, 'downloads') }) });
      assert(duplicate.status === 409, `Duplicate add returned ${duplicate.status}, expected 409`);
      const paused = await request(`/api/torrents/${id}/pause`, { method: 'POST' });
      assert(paused.status === 200 && paused.body.data.desired_state === 'paused', 'Pause intent was not persisted');
      const resumed = await request(`/api/torrents/${id}/resume`, { method: 'POST' });
      assert(resumed.status === 200 && resumed.body.data.desired_state === 'active', 'Resume intent was not persisted');
      const visible = await waitFor(async () => { const list = await request('/api/torrents'); const found = list.body.data?.find(t => t.id === id && t.engineStatus); return found?.engineStatus?.totalWantedDone === fixture.payload.length ? found : false; }, 45000, 'real engine download and verification of every payload byte');
      assert(visible.engineStatus.totalWanted === fixture.payload.length, 'Engine total does not match generated payload');
      assert(String(visible.engineStatus.state).toLowerCase() === 'seeding', `Completed local torrent state is ${visible.engineStatus.state}, expected seeding`);
      const downloadedPath = path.join(ownedRoot, fixture.name);
      assert(fs.existsSync(downloadedPath), 'Downloaded file is missing from BitT-owned storage');
      const hashObserved = crypto.createHash('sha256').update(fs.readFileSync(downloadedPath)).digest('hex');
      assert(hashExpected === hashObserved, 'Downloaded SHA-256 differs from the deterministic local seed');
      assert(webSeed.requests > 0, 'Controlled localhost HTTP seed did not serve the payload');
      for (let i = 0; i < 3; i++) {
        const p = await request(`/api/torrents/${id}/pause`, { method: 'POST' });
        assert(p.status === 200, `Rapid pause ${i + 1} failed`);
        const r = await request(`/api/torrents/${id}/resume`, { method: 'POST' });
        assert(r.status === 200, `Rapid resume ${i + 1} failed`);
      }
      await withTimeout(webSeed.close, 3000, 'localhost web-seed close');
      return { observed: { id, desiredState: 'active', engineState: visible.engineStatus.state, totalWanted: visible.engineStatus.totalWanted, totalWantedDone: visible.engineStatus.totalWantedDone, originalSha256: hashExpected, downloadedSha256: hashObserved, webSeedRequests: webSeed.requests, duplicateStatus: duplicate.status, rapidPauseResumePairs: 3 }, assertions: ['HTTP add 201', 'actual controlled localhost download', 'downloaded payload SHA-256 exact', 'duplicate HTTP 409', 'pause then resume desired state', 'engine verified all bytes', 'engine seeding state', 'three rapid pause/resume pairs'] };
    });
  await expectTest('torrent.multifile-paths', 'Download and safely remove a generated nested multi-file torrent with spaces in its paths',
    'C++ paths match libtorrent storage paths, the backend accepts the manifest, every downloaded file matches its fixture, and unrelated data survives removal', async () => {
      const source = createMultiFileSource();
      const webSeed = await startLocalMultiFileWebSeed(source);
      app.cleanups.push(webSeed.close);
      const fixture = createMultiFileFixture(app.fixture, source, webSeed.url);
      const added = await request('/api/torrents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ torrentPath: fixture.torrentPath, savePath: path.join(app.fixture, 'multifile-downloads') }),
      });
      assert(added.status === 201 && added.body.success, `Nested multi-file torrent was rejected: ${JSON.stringify(added.body)}`);
      const torrent = added.body.data;
      const expectedManifest = source.files.map(file => `${source.name}/${file.path.join('/')}`);
      const observedManifest = JSON.parse(torrent.owned_files_manifest);
      assert(JSON.stringify(observedManifest) === JSON.stringify(expectedManifest),
        `Backend manifest paths differ from the normalized libtorrent paths: ${JSON.stringify(observedManifest)}`);
      assert(expectedManifest.every(filePath => !filePath.includes('\\')), 'Manifest contains a Windows-native separator');
      assert(Number(torrent.total_size) === source.files.reduce((sum, file) => sum + file.payload.length, 0),
        'Backend torrent size differs from the generated fixture size');

      const resumed = await request(`/api/torrents/${torrent.id}/resume`, { method: 'POST' });
      assert(resumed.status === 200, 'Generated multi-file torrent did not resume');
      const completed = await waitFor(async () => {
        const list = await request('/api/torrents');
        const current = list.body.data?.find(item => item.id === torrent.id && item.engineStatus);
        return current?.engineStatus?.totalWantedDone === Number(torrent.total_size) ? current : false;
      }, 45000, 'real engine download and verification of every nested file');
      const savePath = torrent.save_path;
      const observedHashes = [];
      for (let i = 0; i < source.files.length; i++) {
        const file = source.files[i];
        const fullPath = path.join(savePath, source.name, ...file.path);
        assert(fs.existsSync(fullPath), `Downloaded nested file is missing: ${expectedManifest[i]}`);
        const expectedHash = crypto.createHash('sha256').update(file.payload).digest('hex');
        const actualHash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
        assert(actualHash === expectedHash, `Downloaded bytes differ for ${expectedManifest[i]}`);
        observedHashes.push(actualHash);
      }
      assert(webSeed.requests > 0, 'Generated local multi-file seed served no requests');

      const unrelatedPath = path.join(savePath, 'user note.txt');
      fs.writeFileSync(unrelatedPath, 'preserve this unrelated file');
      const deleted = await request(`/api/torrents/${torrent.id}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deleteDownloadedFiles: true }),
      });
      assert(deleted.status === 200, `Safe nested-file removal failed: ${JSON.stringify(deleted.body)}`);
      for (const file of source.files) {
        assert(!fs.existsSync(path.join(savePath, source.name, ...file.path)), `Owned nested file remained after removal: ${file.path.join('/')}`);
      }
      assert(fs.readFileSync(unrelatedPath, 'utf8') === 'preserve this unrelated file', 'Unrelated file contents changed during torrent removal');
      assert(fs.existsSync(path.join(savePath, '.bitt-storage-owner')), 'Ownership marker was removed while unrelated data remained');
      return {
        observed: {
          torrentId: torrent.id,
          totalSize: Number(torrent.total_size),
          totalWantedDone: completed.engineStatus.totalWantedDone,
          manifestPaths: expectedManifest,
          fileSha256: observedHashes,
          webSeedRequests: webSeed.requests,
          removalStatus: deleted.status,
          unrelatedFilePreserved: true,
        },
        assertions: [
          'C++ serialized paths match libtorrent storage paths and use forward slashes',
          'backend accepted the normalized nested manifest',
          'all nested fixture files downloaded and matched SHA-256',
          'owned nested files removed through the API',
          'unrelated file and its ownership marker preserved',
        ],
      };
    });
  const firstStopStarted = Date.now();
  const initialStop = await stopApp(app);
  record('shutdown.lifecycle.first', 'Gracefully stop the app after persisting a completed torrent', cleanShutdown(initialStop) ? 'PASS' : 'FAIL', firstStopStarted, 'Graceful stop, engine marker cleared, ports released', initialStop, ['owned identities checked after parent exit', 'ports released', 'marker absent after engine teardown'], { pids: [app.electron.pid, app.backendPid, app.enginePid] });
  const restarted = await startApp('lifecycle-restart', app.data);
  await expectTest('torrent.persistence-restart', 'Restart the real Electron stack and recover the isolated SQLite torrent record and payload', 'Same application record and complete engine state are restored', async () => {
    const list = await request('/api/torrents');
    assert(list.status === 200 && Array.isArray(list.body.data) && list.body.data.length === 1, `Expected one persisted torrent, got ${JSON.stringify(list.body)}`);
    const restored = list.body.data[0];
    assert(restored.id === originalTorrentId, `Restored SQLite ID ${restored.id} differs from original ID ${originalTorrentId}`);
    assert(restored.desired_state === 'active' && restored.engineStatus, 'Persisted active state or engine restoration missing');
    assert(restored.engineStatus.totalWanted === expectedFixtureSize, `Restored expected size ${restored.engineStatus.totalWanted} differs from fixture size ${expectedFixtureSize}`);
    assert(restored.engineStatus.totalWantedDone === expectedFixtureSize, `Restored progress ${restored.engineStatus.totalWantedDone} differs from fixture size ${expectedFixtureSize}`);
    return { observed: { id: restored.id, originalId: originalTorrentId, desiredState: restored.desired_state, engineState: restored.engineStatus.state, totalWantedDone: restored.engineStatus.totalWantedDone, totalWanted: restored.engineStatus.totalWanted, expectedFixtureSize, electronPid: restarted.electron.pid }, assertions: ['SQLite ID unchanged across restart', 'active desired state survived', 'engine re-added torrent', 'restored total and progress equal expected fixture size'], extra: { pids: [restarted.electron.pid, restarted.backendPid, restarted.enginePid] } };
  });
  const finalStopStarted = Date.now();
  const stop = await stopApp(restarted);
  record('shutdown.lifecycle', 'Lifecycle suite cleanup releases all test-owned processes and ports', cleanShutdown(stop) ? 'PASS' : 'FAIL', finalStopStarted, 'All owned processes exit and ports released; marker absent', stop, ['owned identities checked after parent exit', 'ports released', 'marker absent']);
}
async function suiteCrash() {
  const app = await startApp('crash');
  const fixture = createFixture(app.fixture, 'qa-crash-renderer-stats.bin');
  const added = await request('/api/torrents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ torrentPath: fixture.torrentPath, savePath: path.join(app.fixture, 'crash-downloads') }) });
  assert(added.status === 201, `Crash-suite fixture add failed: ${JSON.stringify(added.body)}`);
  const liveTorrentId = added.body.data.id;
  const resumedFixture = await request(`/api/torrents/${liveTorrentId}/resume`, { method: 'POST' });
  assert(resumedFixture.status === 200, 'Crash-suite fixture did not become active');
  const row = app.page.locator('.torrent-table tbody tr').filter({ hasText: fixture.name });
  await waitFor(async () => (await row.count()) > 0 && (await row.locator('.status-pill').textContent({ timeout: 1000 }))?.trim() === 'Downloading', 15000, 'renderer initial torrent statistics');
  await expectTest('crash.engine', 'Terminate only the owned engine process and verify automatic replacement and backend readiness',
    'Engine PID changes and health returns ready', async () => {
      const before = app.enginePid; const started = Date.now();
      const beforeIdentity = currentOwnedIdentity(app, before);
      assert(beforeIdentity, 'Refusing to terminate an engine without a matching tracked process identity');
      await terminateOwnedIdentity(app, beforeIdentity, 'engine-crash test');
      const replacement = await waitFor(() => {
        const pid = listeningPid(5000)[0];
        return pid && pid !== before && currentOwnedIdentity(app, pid) ? pid : false;
      }, 25000, 'replacement owned engine listener');
      await waitFor(async () => { const h = await request('/health'); return h.body.ready && h.body.engineAvailable; }, 25000, 'backend recovery readiness');
      app.enginePid = replacement;
      return { observed: { previousEnginePid: before, replacementEnginePid: replacement, recoveryMs: Date.now() - started }, assertions: ['old engine was an owned descendant', 'new engine PID', 'backend ready after recovery'], extra: { pids: [app.electron.pid, app.backendPid, before, replacement], recoveryDurationMs: Date.now() - started } };
    });
  await expectTest('crash.backend', 'Terminate the owned backend process tree and verify desktop automatic replacement and SSE reconnection',
    'New backend instance restores the torrent and the renderer receives fresh paused statistics over SSE', async () => {
      const oldBackend = listeningPid(3000)[0];
      const oldBackendIdentity = oldBackend && currentOwnedIdentity(app, oldBackend);
      assert(oldBackendIdentity, 'Refusing to terminate a backend without a matching tracked process identity');
      const oldSnapshot = await request('/api/torrents');
      assert(oldSnapshot.status === 200 && oldSnapshot.body.instanceId, 'Could not capture the original backend instance ID');
      const started = Date.now();
      const terminated = await terminateOwnedSubtree(app, oldBackendIdentity, 'backend-crash test');
      const replacementBackend = await waitFor(() => {
        const pid = listeningPid(3000)[0];
        return pid && pid !== oldBackend && currentOwnedIdentity(app, pid) ? pid : false;
      }, 25000, 'replacement owned backend listener');
      await waitFor(async () => { const h = await request('/health'); return h.body.ready && h.body.engineAvailable; }, 25000, 'replacement backend readiness');
      const replacementEngine = listeningPid(5000)[0];
      const replacementEngineIdentity = replacementEngine && currentOwnedIdentity(app, replacementEngine);
      assert(replacementEngineIdentity && replacementEngine !== app.enginePid, 'Backend crash did not replace the engine child with a tracked identity');
      app.backendPid = replacementBackend;
      app.enginePid = replacementEngine;
      const restoredSnapshot = await waitFor(async () => {
        const current = await request('/api/torrents');
        return current.status === 200 && current.body.instanceId !== oldSnapshot.body.instanceId && current.body.data?.some(t => t.id === liveTorrentId && t.engineStatus) ? current : false;
      }, 15000, 'new backend instance and restored torrent statistics');
      const paused = await request(`/api/torrents/${liveTorrentId}/pause`, { method: 'POST' });
      assert(paused.status === 200 && paused.body.data.desired_state === 'paused', 'Replacement backend did not accept the pause update');
      const rendererStats = await waitFor(async () => {
        const status = (await row.locator('.status-pill').textContent({ timeout: 1000 }))?.trim();
        const progress = (await row.locator('.metric-note').textContent({ timeout: 1000 }))?.trim();
        return status === 'Paused' && progress?.includes('/') ? { status, progress } : false;
      }, 15000, 'fresh paused renderer statistics after SSE reconnect');
      const connection = await waitFor(async () => (await app.page.getByText('Live updates connected', { exact: true }).count()) > 0, 15000, 'frontend SSE reconnection');
      void connection;
      return { observed: { oldBackendPid: oldBackend, terminatedOwnedPids: terminated, replacementBackendPid: replacementBackend, replacementEnginePid: replacementEngine, oldInstanceId: oldSnapshot.body.instanceId, newInstanceId: restoredSnapshot.body.instanceId, restoredTorrentId: liveTorrentId, rendererStats, recoveryMs: Date.now() - started }, assertions: ['only tracked identities were terminated', 'backend and engine PIDs replaced', 'backend instance ID changed', 'replacement snapshot restored the torrent', 'pause API update arrived in fresh renderer SSE statistics', 'renderer showed a valid progress metric'], extra: { recoveryDurationMs: Date.now() - started, pids: [app.electron.pid, oldBackend, replacementBackend, replacementEngine] } };
    });
  const stopStarted = Date.now();
  const stop = await stopApp(app);
  record('shutdown.crash', 'Crash suite cleanup releases owned processes and ports', cleanShutdown(stop) ? 'PASS' : 'FAIL', stopStarted, 'No tracked process identity remains; marker absent', stop, ['owned identities checked after parent exit', 'ports released', 'marker absent']);
}
async function suiteStorage() {
  let app = await startApp('storage');
  try { await expectTest('storage.corrupt-resume', 'Restart the real app with a corrupt resume file for a persisted isolated torrent', 'Recovery restores the SQLite record and engine while corrupt resume bytes are discarded or replaced', async () => {
    const fixture = createFixture(app.fixture, 'corrupt-resume-payload.bin');
    const savePath = path.join(app.fixture, 'corrupt-downloads');
    const initial = await request('/api/torrents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ torrentPath: fixture.torrentPath, savePath }) });
    assert(initial.status === 201, `Initial fixture add failed: ${JSON.stringify(initial.body)}`);
    const infoHash = initial.body.data.info_hash_v1;
    assert(typeof infoHash === 'string' && /^[a-f0-9]{40}$/i.test(infoHash), 'Backend did not expose the expected v1 info hash');
    const stopped = await stopApp(app);
    assert(cleanShutdown(stopped), `Could not establish a clean setup shutdown before corrupting isolated resume data: ${JSON.stringify(stopped)}`);
    const resumeDirectory = path.join(app.data, 'resume-data');
    fs.mkdirSync(resumeDirectory, { recursive: true });
    const resumePath = path.join(resumeDirectory, `${infoHash.toLowerCase()}.fastresume`);
    const corruptBytes = 'not-valid-bencoded-resume-data';
    fs.writeFileSync(resumePath, corruptBytes);
    app = await startApp('storage-corrupt-recovery', app.data);
    const restored = await waitFor(async () => { const list = await request('/api/torrents'); return list.body.data?.find(t => t.id === initial.body.data.id && t.engineStatus) || false; }, 10000, 'persisted record recovery after corrupt-resume startup');
    const resumeReplaced = !fs.existsSync(resumePath) || fs.readFileSync(resumePath, 'utf8') !== corruptBytes;
    assert(resumeReplaced, `Matching corrupt resume file remained byte-for-byte unchanged after real process restart: ${resumePath}; info hash ${infoHash}`);
    return { observed: { id: restored.id, desiredState: restored.desired_state, engineState: restored.engineStatus.state, isolatedResumePath: resumePath, backendInfoHash: infoHash, corruptInputReplacedOrRemoved: resumeReplaced }, assertions: ['resume filename derived from real backend-reported info hash', 'torrent record persisted in isolated SQLite', 'real engine recovery accepted the record', 'corrupt bytes no longer retained verbatim'] };
  }); } catch { /* Keep running independent storage checks; expectTest already records the failure. */ }
  await expectTest('storage.missing-directory', 'Add a torrent with a nonexistent selected download directory and verify safe directory creation',
    'Request succeeds and BitT creates storage only beneath the isolated QA fixture root', async () => {
      const fixture = createFixture(app.fixture, 'missing-dir-payload.bin');
      const selected = path.join(app.fixture, 'not-created-yet');
      assert(!fs.existsSync(selected), 'Test precondition failed: selected path already exists');
      const result = await request('/api/torrents', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ torrentPath: fixture.torrentPath, savePath: selected }) });
      assert(result.status === 201, `Missing directory request returned ${result.status}: ${JSON.stringify(result.body)}`);
      const entries = fs.readdirSync(selected);
      assert(entries.length === 1 && entries[0].startsWith('BitT-'), `Unexpected directory contents: ${entries.join(', ')}`);
      return { observed: { status: result.status, createdPath: selected, ownedEntry: entries[0] }, assertions: ['isolated selected path initially absent', 'HTTP 201', 'only BitT-owned directory created'] };
    });
  const stopStarted = Date.now();
  const stop = await stopApp(app);
  record('shutdown.storage', 'Storage suite cleanup releases owned processes and ports', cleanShutdown(stop) ? 'PASS' : 'FAIL', stopStarted, 'No owned process remains; marker absent', stop, ['owned identities checked after parent exit', 'ports released', 'marker absent']);
}
async function suiteSoak() {
  const app = await startApp('soak');
  const started = Date.now(); const samples = [];
  const endAt = Date.now() + soakMinutes * 60_000;
  const pids = [...app.ownedIdentities.values()].map(identity => identity.pid);
  await expectTest('stability.soak', `Sample owned-process CPU and memory for ${soakMinutes} minute(s)`, `All owned processes stay present and backend stays ready for ${soakMinutes} minute(s)`, async () => {
    let lastHealth;
    while (Date.now() < endAt) {
      const current = refreshOwnedProcesses(app);
      assert(current.live.some(identity => identity.pid === app.backendPid), 'Backend exited unexpectedly during soak');
      assert(current.live.some(identity => identity.pid === app.enginePid), 'Engine exited unexpectedly during soak');
      const health = await request('/health');
      assert(health.status === 200 && health.body.ready === true && health.body.engineAvailable === true,
        `Backend health/readiness failed during soak: ${JSON.stringify(health.body)}`);
      lastHealth = health.body;
      const cmd = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Select-Object Id,CPU,WorkingSet64 | ConvertTo-Json -Compress`;
      const sample = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      assert(!sample.error && sample.status === 0, `Resource sample failed: ${sample.error?.message || sample.stderr}`);
      samples.push({ at: new Date().toISOString(), health: lastHealth, processes: sample.stdout.trim() ? JSON.parse(sample.stdout) : [] });
      await delay(5000);
    }
    return { observed: { sampleCount: samples.length, lastHealth, lastSample: samples.at(-1), pids }, assertions: ['owned process identities sampled', 'backend returned UP and ready at every sample', 'engineAvailable stayed true', 'CPU and working set sampled', 'no unexpected backend/engine exit'], extra: { resourceSamples: samples, pids } };
  });
  const stopStarted = Date.now();
  const stop = await stopApp(app);
  record('shutdown.soak', 'Soak cleanup releases owned processes and ports', cleanShutdown(stop) ? 'PASS' : 'FAIL', stopStarted, 'No owned process remains; marker absent', stop, ['owned identities checked after parent exit', 'ports released', 'marker absent']);
}

async function runSuite() {
  if (!['quick', 'crash', 'lifecycle', 'storage', 'network', 'full', 'soak'].includes(selected)) throw new Error(`Unknown suite: ${selected}`);
  if (selected === 'quick') await suiteQuick();
  else if (selected === 'crash') await suiteCrash();
  else if (selected === 'lifecycle') await suiteLifecycle();
  else if (selected === 'storage') await suiteStorage();
  else if (selected === 'soak') await suiteSoak();
  else if (selected === 'network') record('network.controlled-peer', 'Network loss and reconnection against a controlled local peer', 'SKIPPED', Date.now(), 'Controlled peer pauses and resumes without altering host networking', 'Repository has no deterministic peer swarm harness; no host adapter or firewall changes were made.', ['No system network changes performed']);
  else {
    await suiteQuick(); await suiteCrash(); await suiteLifecycle(); await suiteStorage();
    record('network.controlled-peer', 'Network loss and reconnection against a controlled local peer', 'SKIPPED', Date.now(), 'Controlled peer pauses and resumes without altering host networking', 'No deterministic local peer swarm exists in the current repository.', ['No system network changes performed']);
    record('crash.repeated-backend', 'Repeated unexpected backend crashes and automatic replacement', 'SKIPPED', Date.now(), 'Repeated backend process-tree replacement without orphans', 'A single backend crash/replacement is automated; retry-loop exhaustion and repeated crash timing are left manual to avoid racing the desktop supervisor retry state.', ['Single backend crash replacement passed']);
    record('crash.retry-exhaustion', 'Backend restart retry exhaustion', 'MANUAL', Date.now(), 'Three failed restart attempts leave no orphaned processes and report exhaustion', 'The supervisor launches real backend and engine children; inducing three startup failures safely requires a controllable backend fault seam that the current app does not expose.', ['No process-manager fault injection added']);
    record('resume.unclean-piece-verification', 'Unclean shutdown rechecks downloaded pieces beyond the latest checkpoint', 'SKIPPED', Date.now(), 'Existing bytes verify after interrupted transfer and active/paused intent is preserved', 'The lifecycle suite verifies completed payload persistence after clean restart. A controlled peer plus mid-transfer crash/checkpoint boundary is not available in this runner.', ['No mocked progress accepted as verification']);
    record('torrent.concurrent-removal', 'Multiple concurrent torrents and rapid removal operations', 'SKIPPED', Date.now(), 'Multiple active fixtures can be removed without affecting unrelated files', 'The deterministic real torrent lifecycle currently covers one torrent, duplicate handling and rapid pause/resume; concurrent removal is not yet automated.', ['No existing user data touched']);
  }
}

(async () => {
  try { await runSuite(); }
  catch (error) {
    console.error(error.stack || error);
    if (!report.tests.some(test => test.status === 'FAIL')) {
      record('runner.infrastructure', 'QA runner startup and suite orchestration', 'FAIL', Date.parse(report.startedAt),
        'Selected suite starts and completes with explicit assertions', error.message,
        [error.stack || String(error)], { evidence: activeApp?.work || artifactRoot });
    }
    if (activeApp) {
      try { await stopApp(activeApp); }
      catch (cleanupError) { report.cleanupError = cleanupError.stack || String(cleanupError); }
    }
  } finally {
    if (report.cleanupFailures.length && !report.tests.some(test => test.id === 'runner.cleanup')) {
      record('runner.cleanup', 'All test-owned processes and cleanup resources are released', 'FAIL', Date.parse(report.startedAt),
        'No owned identities survive cleanup and every cleanup operation completes', report.cleanupFailures,
        ['cleanup failures are retained in the report', 'no unrelated process was terminated']);
    }
    report.finishedAt = new Date().toISOString();
    report.durationMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
    report.totals = Object.fromEntries(['PASS', 'FAIL', 'SKIPPED', 'MANUAL'].map(s => [s, report.tests.filter(t => t.status === s).length]));
    const output = path.join(artifactRoot, 'report.json');
    fs.writeFileSync(output, JSON.stringify(report, null, 2));
    console.log('\nBitT system QA');
    for (const test of report.tests) console.log(`${test.status.padEnd(7)} ${test.id} (${test.durationMs} ms) — ${test.description}`);
    console.log(`Totals: ${JSON.stringify(report.totals)}`);
    console.log(`JSON: ${output}`);
    process.exitCode = report.totals.FAIL || report.cleanupFailures.length || report.cleanupError ? 1 : 0;
  }
})();
