<#
.SYNOPSIS
    Build a standalone portable Windows executable (dist\QQNT-Media-Studio.exe) using PyInstaller.
.EXAMPLE
    .\build_exe.ps1
.EXAMPLE
    .\build_exe.ps1 -Mirror
#>
[CmdletBinding()]
param(
    [switch]$Mirror,
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$BuildVenv = Join-Path $Root '.build-venv'
$VenvPy = Join-Path $BuildVenv 'Scripts\python.exe'

function Find-SystemPython {
    foreach ($candidate in @('py', 'python', 'python3')) {
        $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }
        try {
            if ($candidate -eq 'py') {
                $exe = & $cmd.Source -3 -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $exe -and (Test-Path $exe.Trim())) { return $exe.Trim() }
            } else {
                $ok = & $cmd.Source -c "import sys; print(sys.version_info >= (3, 9))" 2>$null
                if ($LASTEXITCODE -eq 0 -and $ok -eq 'True') { return $cmd.Source }
            }
        } catch {}
    }
    throw "Python 3.9+ is required to build the executable."
}

$sysPy = Find-SystemPython
Write-Host "[1/3] Preparing isolated build venv (.build-venv)..." -ForegroundColor Cyan
if ($Clean -and (Test-Path $BuildVenv)) {
    Remove-Item -LiteralPath $BuildVenv -Recurse -Force
}
if (-not (Test-Path $VenvPy)) {
    & $sysPy -m venv $BuildVenv
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$pipExtra = @()
if ($Mirror) {
    $pipExtra += @('-i', 'https://pypi.tuna.tsinghua.edu.cn/simple')
}

Write-Host "[2/3] Installing minimal runtime deps + PyInstaller..." -ForegroundColor Cyan
& $VenvPy -m pip install --upgrade -r (Join-Path $Root 'requirements.txt') pyinstaller @pipExtra
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "[3/3] Packaging dist\QQNT-Media-Studio.exe..." -ForegroundColor Cyan
$pyiArgs = @(
    '-m', 'PyInstaller',
    '--noconfirm',
    '--clean',
    '--onefile',
    '--console',
    '--name', 'QQNT-Media-Studio',
    '--paths', (Join-Path $Root 'scripts'),
    '--add-data', "$(Join-Path $Root 'web');web",
    '--hidden-import', 'plan_by_chat',
    '--hidden-import', 'qq_db',
    '--hidden-import', 'fetch_sqlcipher',
    '--hidden-import', 'pysilk',
    '--hidden-import', 'PIL',
    '--exclude-module', 'cv2',
    '--exclude-module', 'numpy',
    '--exclude-module', 'tkinter',
    '--exclude-module', 'matplotlib',
    '--exclude-module', 'scipy',
    '--exclude-module', 'unittest',
    '--exclude-module', 'pydoc',
    (Join-Path $Root 'scripts\web_ui.py')
)

Push-Location $Root
try {
    & $VenvPy @pyiArgs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

$exe = Join-Path $Root 'dist\QQNT-Media-Studio.exe'
if (-not (Test-Path $exe)) {
    throw "Build failed: $exe not found"
}
$sizeMB = [math]::Round((Get-Item $exe).Length / 1MB, 2)
Write-Host "`nBuild succeeded: $exe ($sizeMB MB)" -ForegroundColor Green
