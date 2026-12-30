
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

# 4. Stage the canonical Windows Release engine and its runtime DLLs.
$CanonicalEngineDirectory = Join-Path $ProjectRoot "engine/build-vcpkg2/Release"
$EngineDirectory = Join-Path $PSScriptRoot "engine"

$RequiredEngineFiles = @(
    "tcp_server.exe",
    "torrent-rasterbar.dll",
    "libcrypto-3-x64.dll",
    "libssl-3-x64.dll"
)

# Clear only generated engine staging resources first so a failed copy cannot
# leave old binaries available for a later packaging command.
Reset-Directory $EngineDirectory

foreach ($File in $RequiredEngineFiles) {
    $SourceFile = Join-Path $CanonicalEngineDirectory $File
    if (!(Test-Path -LiteralPath $SourceFile -PathType Leaf)) {
        throw "Canonical Release engine file missing: $SourceFile"
    }

    $SourceHash = (Get-FileHash -LiteralPath $SourceFile -Algorithm SHA256 -ErrorAction Stop).Hash
    $StagedFile = Join-Path $EngineDirectory $File
    try {
        Copy-Item -LiteralPath $SourceFile -Destination $StagedFile -Force -ErrorAction Stop
    }
    catch {
        throw "Failed to stage engine file '$File' from '$SourceFile': $($_.Exception.Message)"
    }

    if (!(Test-Path -LiteralPath $StagedFile -PathType Leaf)) {
        throw "Engine staging did not produce required file: $StagedFile"
    }

    $StagedHash = (Get-FileHash -LiteralPath $StagedFile -Algorithm SHA256 -ErrorAction Stop).Hash
    if ($StagedHash -ne $SourceHash) {
        throw "Engine staging hash mismatch for '$File' (source $SourceHash, staged $StagedHash)"
    }

    Write-Host "Verified engine resource $File ($StagedHash)"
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
