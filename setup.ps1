<#
.SYNOPSIS
    One-click setup for QQNT Media Studio (venv + Python dependencies + SQLCipher CLI).
.EXAMPLE
    .\setup.ps1
.EXAMPLE
    .\setup.ps1 -Mirror
#>
[CmdletBinding()]
param(
    [switch]$Mirror,
    [switch]$SkipSqlcipher,
    [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$VenvDir = Join-Path $Root '.venv'
$VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
$SqlcipherExe = Join-Path $Root 'sqlcipher\bin\sqlcipher.exe'
$ConfigPath = Join-Path $Root 'local.config.json'

function Find-SystemPython {
    foreach ($candidate in @('py', 'python', 'python3')) {
        $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }
        try {
            if ($candidate -eq 'py') {
                $ver = & $cmd.Source -3 -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null
                if ($LASTEXITCODE -eq 0 -and $ver) {
                    $exe = & $cmd.Source -3 -c "import sys; print(sys.executable)" 2>$null
                    if ($exe -and (Test-Path $exe)) { return $exe.Trim() }
                }
            } else {
                $ver = & $cmd.Source -c "import sys; print(sys.version_info >= (3, 9))" 2>$null
                if ($LASTEXITCODE -eq 0 -and $ver -eq 'True') {
                    return $cmd.Source
                }
            }
        } catch {}
    }
    return $null
}

function Find-NtqqCandidates {
    $found = New-Object System.Collections.Generic.List[string]
    $roots = @(
        (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Tencent Files'),
        'C:\Tencent Files',
        'D:\Tencent Files',
        'D:\QQ\Tencent Files',
        'E:\Tencent Files',
        'E:\QQ\Tencent Files'
    ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

    foreach ($r in $roots) {
        Get-ChildItem -LiteralPath $r -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            $nt = Join-Path $_.FullName 'nt_qq'
            if (Test-Path (Join-Path $nt 'nt_data')) {
                if (-not $found.Contains($nt)) { $found.Add($nt) }
            }
        }
    }
    return $found
}

Write-Host "=== QQNT Media Studio 一键环境配置 ===" -ForegroundColor Cyan

# 1. Python & venv
$sysPy = Find-SystemPython
if (-not $sysPy) {
    Write-Error "未检测到 Python 3.9+。请先从 https://www.python.org/downloads/ 安装 Python 3.12（勾选 Add python.exe to PATH）后重试。"
    exit 1
}
Write-Host "[1/3] 检测到 Python: $sysPy" -ForegroundColor Green

if (-not (Test-Path $VenvPy)) {
    Write-Host "      正在创建项目独立虚拟环境 .venv ..."
    & $sysPy -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "      已存在虚拟环境: $VenvDir"
}

# 2. Install Python packages
Write-Host "[2/3] 正在安装 Python 依赖 (Pillow, pysilk-mod)..." -ForegroundColor Green
$pipArgs = @('-m', 'pip', 'install', '--upgrade', '-r', (Join-Path $Root 'requirements.txt'))
if ($Mirror) {
    $pipArgs += @('-i', 'https://pypi.tuna.tsinghua.edu.cn/simple')
}
& $VenvPy @pipArgs
if ($LASTEXITCODE -ne 0 -and -not $Mirror) {
    Write-Host "      默认源安装失败，自动切换清华镜像重试..." -ForegroundColor Yellow
    & $VenvPy -m pip install --upgrade -r (Join-Path $Root 'requirements.txt') -i 'https://pypi.tuna.tsinghua.edu.cn/simple'
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# 3. Fetch SQLCipher CLI (MSYS2)
if (-not $SkipSqlcipher) {
    if (Test-Path $SqlcipherExe) {
        Write-Host "[3/3] SQLCipher CLI 已就绪: $SqlcipherExe" -ForegroundColor Green
    } else {
        Write-Host "[3/3] 正在从 MSYS2 下载 SQLCipher CLI 及运行库..." -ForegroundColor Green
        & $VenvPy -B -X utf8 (Join-Path $Root 'scripts\fetch_sqlcipher.py') --dest (Join-Path $Root 'sqlcipher')
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
}

# 4. Optional local.config.json auto-discovery
if (-not $NonInteractive -and -not (Test-Path $ConfigPath)) {
    $cands = Find-NtqqCandidates
    if ($cands.Count -gt 0) {
        Write-Host "`n检测到以下本机 QQNT 数据目录：" -ForegroundColor Cyan
        for ($i = 0; $i -lt $cands.Count; $i++) {
            Write-Host "  [$($i + 1)] $($cands[$i])"
        }
        $pick = Read-Host "输入序号设为默认目录（直接回车跳过，稍后可通过 -Ntqq 指定）"
        $idx = 0
        if ([int]::TryParse($pick, [ref]$idx) -and $idx -ge 1 -and $idx -le $cands.Count) {
            $chosen = $cands[$idx - 1]
            $defaultWork = Join-Path $Root 'work'
            $cfg = [ordered]@{
                ntqq = $chosen
                work = $defaultWork
            }
            $cfg | ConvertTo-Json | Set-Content -LiteralPath $ConfigPath -Encoding UTF8
            Write-Host "已写入本机配置（已被 .gitignore 忽略，不会上传 Git）: $ConfigPath" -ForegroundColor Green
        }
    }
}

Write-Host "`n配置完成！运行以下命令启动 Web 控制台：" -ForegroundColor Cyan
Write-Host "  .\run_local.ps1 -Action Web" -ForegroundColor White
Write-Host "或直接双击目录中的 start_web.bat" -ForegroundColor White
