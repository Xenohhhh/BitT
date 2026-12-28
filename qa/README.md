# BitT system QA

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

Network outage against peers, repeated backend crashes/retry exhaustion, mid-transfer unclean piece verification, and concurrent torrent/removal stress are reported SKIPPED/MANUAL in `Full`: the repository has no controlled multi-peer swarm or supervisor fault seam. The harness does not change host network or firewall settings and never fills the host disk. Engine, backend, and frontend tests cover synthetic storage-error propagation and state handling; they do not establish real Windows disk-full behavior. The M07 evidence and unresolved native failure are documented in [KNOWN_ISSUES.md](KNOWN_ISSUES.md). JSON reports and process logs are retained under `qa/artifacts/<run-id>/`.
