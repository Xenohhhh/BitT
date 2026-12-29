# BitT system QA and Windows package verification

Run from the repository root in PowerShell:

```powershell
.\qa\run.ps1                         # complete safe suite (builds first)
.\qa\run.ps1 -Suite Quick
.\qa\run.ps1 -Suite Crash
.\qa\run.ps1 -Suite Lifecycle
.\qa\run.ps1 -Suite Storage
.\qa\run.ps1 -Suite Network
.\qa\run.ps1 -Suite Soak -SoakMinutes 30
.\qa\run.ps1 -Suite Full -NoBuild    # use already-built applications
```

Supported suite names are `Quick`, `Crash`, `Lifecycle`, `Storage`, `Network`, `Full`, and `Soak`. The only runner-specific option is `-SoakMinutes` for the Soak suite. M07 VHD provisioning, disk-full reproduction, debugger attachment, and alternate engine paths are not runner options.

The runner checks ports 3000, 5000 and 5173 before startup and refuses to launch if an unrelated process owns a required port. If a Vite process is already serving this exact repository, the harness verifies its command and reuses it without taking ownership or stopping it. It starts the real Electron development app, which starts the real backend and C++ engine. `BITT_QA_DATA_DIR` is an opt-in development-only data path used by the harness; each run receives a new directory under `qa/artifacts/`. The runner tracks owned process identities using PID, creation time and executable path, including descendants discovered during runtime. Graceful Electron shutdown allows 65 seconds for Electron's 55-second shutdown window. Cleanup then terminates only still-matching tracked identities individually, so a reused PID or unrelated process is left alone. Startup failures use the same cleanup path, and final reports fail if owned processes or cleanup failures remain.

The lifecycle suite creates a deterministic single-file torrent with a temporary localhost HTTP web seed. It checks an actual engine download, SHA-256, seeding, duplicate handling, rapid pause/resume, SQLite persistence across Electron restarts, and re-verification. It is a controlled web-seed transfer, not a multi-peer swarm. The crash suite kills only the verified owned engine or backend process tree and checks automatic replacement plus frontend SSE reconnection. Storage checks missing-directory creation and startup recovery after corrupting only an isolated resume file.


## Packaged application verification

For an isolated packaged launch, pass `--bitt-qa-profile=<absolute-path>` to the Windows executable. Use a dedicated test-owned directory outside the normal packaged and development data directories. On first use, the directory must be empty; BitT creates its QA marker there. A later launch may reuse that marker-backed profile to verify persistence. The startup code validates the path synchronously before taking Electron's single-instance lock, rejects relative, root, overlapping and redirected paths, sets Electron `userData` and `sessionData` before readiness, and verifies the resolved paths before backend startup. The backend stores its database and related data below that profile. Invalid profiles stop startup without falling back to normal application data. The argument is consumed by the main process and is not available through renderer IPC. Electron's security settings are unchanged. The existing `BITT_QA_DATA_DIR` option remains development-only.

The Windows packaging workflow stages the engine from `engine/build-vcpkg2/Release`. Build that canonical Release engine whenever engine source changes, then run `npm run dist` from `desktop`; its staging step refreshes `tcp_server.exe`, `torrent-rasterbar.dll`, `libcrypto-3-x64.dll`, and `libssl-3-x64.dll` and checks each staged SHA-256 against its source before packaging. Staging fails on a missing source, copy error, or hash mismatch. The verified unpacked package for the final smoke test was placed in a new subdirectory under the ignored `desktop/release-packaged-verification/` tree. This avoided replacing an earlier package whose `app.asar` had produced an `EBUSY` error. The earlier attempt to isolate data with child-only `APPDATA` and `LOCALAPPDATA` overrides did not change Electron's resolved `userData`; the explicit QA profile resolved that isolation failure. The final run used the QA profile and left both original packaged and development databases and their resume-data inventories unchanged.

The packaged smoke test used a generated legal torrent and a throttled localhost web seed. It confirmed an initially empty isolated library, bundled backend and engine startup, rendering without Vite, and the same torrent record across restart. The torrent was resumed through the UI, paused during transfer, resumed again, completed, and matched the expected SHA-256. It was then removed through the UI with owned-file deletion enabled; the record and owned download directory were gone. Application and seed shutdown completed, and no owned processes or listeners remained. The detailed run report and snapshots are retained under `qa/artifacts/packaged-smoke-final-20261229-025440-3851ab70/`.

## Recorded results and limits

The system QA reports from the canonical-engine regression run (before the packaged-profile and staging changes) recorded Full: 13 PASS, 0 FAIL, 4 SKIPPED, 1 MANUAL, and a five-minute Soak: 2 PASS, 0 FAIL. The soak report sampled process resources and backend health for five minutes; this is limited-duration verification, not long-term stability certification. The Crash suite recorded 3 PASS, 0 FAIL. These results apply to that system-QA revision and are not a claim that every scenario is covered or passed.

On the subsequent working-tree state based on that revision, the desktop build and focused desktop tests for QA-profile initialization passed (12 tests total, including the existing backend-manager tests). Staging validation and SHA-256 checks passed, and the packaged functional smoke test passed its lifecycle assertions. These later checks cover the QA-profile and packaging changes; they do not retroactively change the revision tested by the Full and Soak reports. The reports, package output, and smoke evidence are retained under `qa/artifacts/` and `desktop/release-packaged-verification/`.

M07 real disk-full recovery remains deferred. Storage-error reporting was observed during a real disk-full condition, but the native mmap failure and reliable recovery after space is freed remain unresolved. The minor overflow of long storage-error text is also deferred. See [KNOWN_ISSUES.md](KNOWN_ISSUES.md) for the debugger evidence and limits. The harness does not change host network or firewall settings and never fills the host disk. Engine, backend, and frontend tests cover synthetic storage-error propagation and state handling; those tests do not prove real disk-full recovery. JSON reports and process logs are retained under `qa/artifacts/<run-id>/`.
