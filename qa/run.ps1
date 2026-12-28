param(
    [ValidateSet('Quick', 'Crash', 'Lifecycle', 'Storage', 'Network', 'Full', 'Soak')]
    [string]$Suite = 'Full',
    [ValidateRange(1, 1440)]
    [int]$SoakMinutes = 10,
    [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not $NoBuild) {
    foreach ($package in @('backend', 'desktop', 'frontend')) {
        Write-Host "Building $package..."
        npm --prefix (Join-Path $repoRoot $package) run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    $engineBuild = Join-Path $repoRoot 'engine/build-vcpkg2/CMakeCache.txt'
    if (Test-Path -LiteralPath $engineBuild) {
        Write-Host 'Building the existing engine CMake tree (Release)...'
        cmake --build (Join-Path $repoRoot 'engine/build-vcpkg2') --config Release
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } else {
        throw "Configured engine build tree is missing: $engineBuild"
    }
    $engine = Join-Path $repoRoot 'engine/build-vcpkg2/Release/tcp_server.exe'
    if (-not (Test-Path -LiteralPath $engine)) {
        throw "Engine executable is missing: $engine. Build it using the repository's engine CMake instructions."
    }
}

node (Join-Path $PSScriptRoot 'runner.cjs') --suite $Suite --soak-minutes $SoakMinutes
exit $LASTEXITCODE
