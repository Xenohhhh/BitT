
$ErrorActionPreference = "Stop"

$DesktopDir = Split-Path -Parent $PSScriptRoot
$ProjectRoot = Split-Path -Parent $DesktopDir

Write-Host "Preparing BitT production resources..."

function Reset-Directory($Path) {
    if (Test-Path $Path) {
        Remove-Item $Path -Recurse -Force
    }

    New-Item -ItemType Directory -Force -Path $Path | Out-Null
}

# 1. Refresh compiled backend.
$BackendSource = Join-Path $ProjectRoot "backend/dist"
$BackendTarget = Join-Path $PSScriptRoot "backend/dist"

if (!(Test-Path $BackendSource)) {
    throw "Backend build not found. Build the backend first."
}

Reset-Directory $BackendTarget
Copy-Item "$BackendSource/*" $BackendTarget -Recurse -Force

# 2. Refresh frontend.
$FrontendSource = Join-Path $ProjectRoot "frontend/dist"
$FrontendTarget = Join-Path $PSScriptRoot "frontend"

if (!(Test-Path (Join-Path $FrontendSource "index.html"))) {
    throw "Frontend build not found. Build the frontend first."
}

Reset-Directory $FrontendTarget
New-Item -ItemType Directory -Force -Path $FrontendTarget | Out-Null
Copy-Item "$FrontendSource/*" $FrontendTarget -Recurse -Force

# 3. Verify standalone Node runtime.
$NodeRuntime = Join-Path $DesktopDir "runtime/node.exe"

if (!(Test-Path $NodeRuntime)) {
    throw "Bundled Node runtime not found: $NodeRuntime"
}

# 4. Verify engine runtime files.
$EngineDirectory = Join-Path $PSScriptRoot "engine"

$RequiredEngineFiles = @(
    "tcp_server.exe",
    "torrent-rasterbar.dll",
    "libcrypto-3-x64.dll",
    "libssl-3-x64.dll"
)

foreach ($File in $RequiredEngineFiles) {
    if (!(Test-Path (Join-Path $EngineDirectory $File))) {
        throw "Required engine file missing: $File"
    }
}

# 5. Verify production backend dependencies.
$BackendDependencies = Join-Path $PSScriptRoot "backend/node_modules"

if (!(Test-Path (Join-Path $BackendDependencies "better-sqlite3"))) {
    throw "Production backend dependencies are missing. Run npm ci --omit=dev in desktop/packaging/backend."
}

if (!(Test-Path (Join-Path $PSScriptRoot "backend/package.json"))) {
    throw "Staged backend package.json is missing."
}

Write-Host ""
Write-Host "BitT production staging completed successfully."
