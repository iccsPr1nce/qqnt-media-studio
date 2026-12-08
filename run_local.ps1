<#
.SYNOPSIS
    QQNT Media Studio runner: setup environment, launch local Web UI, or run CLI audit/cleanup.
.EXAMPLE
    .\run_local.ps1 -Action Setup
.EXAMPLE
    .\run_local.ps1 -Action Web
.EXAMPLE
    .\run_local.ps1 -Action Web -Ntqq 'D:\Tencent Files\123456789\nt_qq' -Work 'D:\qq-work'
.EXAMPLE
    .\run_local.ps1 -Action Analyze
.EXAMPLE
    .\run_local.ps1 -Action Plan -Group '123456789' -Friend 'u_example' -Folders 'Pic,Video,Emoji'
.EXAMPLE
    .\run_local.ps1 -Action Delete -DryRun
#>
[CmdletBinding()]
param(
    [ValidateSet('Setup', 'Analyze', 'Usage', 'Plan', 'Delete', 'Web', 'Help')]
    [string]$Action = 'Help',
    [string]$Key,
    [string[]]$Group,
    [string[]]$Friend,
    [string]$Folders = 'Pic,Video,Emoji,Ptt,File',
    [switch]$DryRun,
    [switch]$Apply,
    [switch]$Mirror,
    [int]$Port = 8765,
    [switch]$NoBrowser,
    [ValidateSet('AUTO', 'HMAC_SHA1', 'HMAC_SHA256', 'HMAC_SHA512')]
    [string]$Hmac = 'AUTO',
    [string]$Ntqq,
    [string]$Work,
    [string]$Sqlcipher = "$PSScriptRoot\sqlcipher\bin\sqlcipher.exe"
)

$ErrorActionPreference = 'Stop'

if ($Action -eq 'Setup') {
    $setupScript = Join-Path $PSScriptRoot 'setup.ps1'
    if ($Mirror) { & $setupScript -Mirror } else { & $setupScript }
    exit $LASTEXITCODE
}

function Resolve-PythonExe {
    $venvPy = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
    if (Test-Path $venvPy) { return $venvPy }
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
    throw "未找到 Python 3.9+。请先运行 .\setup.ps1 完成一键环境配置。"
}

function Resolve-LocalConfig {
    $cfgPath = Join-Path $PSScriptRoot 'local.config.json'
    if (Test-Path $cfgPath) {
        try {
            return (Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json)
        } catch {}
    }
    return $null
}

function Find-NtqqAuto {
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

$python = Resolve-PythonExe
$localCfg = Resolve-LocalConfig

if (-not $Work) {
    if ($localCfg -and $localCfg.work) {
        $Work = [string]$localCfg.work
    } else {
        $Work = Join-Path $PSScriptRoot 'work'
    }
}

if ($Action -ne 'Help' -and -not $Ntqq) {
    if ($localCfg -and $localCfg.ntqq -and (Test-Path $localCfg.ntqq)) {
        $Ntqq = [string]$localCfg.ntqq
    } else {
        $cands = Find-NtqqAuto
        if ($cands.Count -eq 1) {
            $Ntqq = $cands[0]
            Write-Host "已自动定位 QQNT 目录: $Ntqq" -ForegroundColor Cyan
        } elseif ($cands.Count -gt 1) {
            Write-Host "检测到多个本机 QQNT 数据目录，请选择：" -ForegroundColor Cyan
            for ($i = 0; $i -lt $cands.Count; $i++) {
                Write-Host "  [$($i + 1)] $($cands[$i])"
            }
            $pick = Read-Host "输入序号"
            $idx = 0
            if ([int]::TryParse($pick, [ref]$idx) -and $idx -ge 1 -and $idx -le $cands.Count) {
                $Ntqq = $cands[$idx - 1]
            }
        }
        if (-not $Ntqq) {
            $Ntqq = Read-Host "请输入你的 QQNT 数据目录路径（例如 D:\Tencent Files\<你的QQ号>\nt_qq）"
        }
        if (-not $Ntqq -or -not (Test-Path $Ntqq)) {
            throw "无效的 QQNT 数据目录：$Ntqq。可通过 -Ntqq 参数指定，或写入 local.config.json。"
        }
        $cfgPath = Join-Path $PSScriptRoot 'local.config.json'
        [ordered]@{ ntqq = $Ntqq; work = $Work } | ConvertTo-Json | Set-Content -LiteralPath $cfgPath -Encoding UTF8
    }
}

if ($Action -eq 'Web') {
    $webScript = Join-Path $PSScriptRoot 'scripts\web_ui.py'
    $webCli = @('-B', '-X', 'utf8', $webScript, '--ntqq', $Ntqq, '--work', $Work, '--sqlcipher', $Sqlcipher, '--port', "$Port")
    if ($NoBrowser) { $webCli += '--no-browser' }
    & $python @webCli
    exit $LASTEXITCODE
}

$script = Join-Path $PSScriptRoot 'scripts\plan_by_chat.py'
if ($Action -eq 'Help') {
    & $python -B -X utf8 $script --help
    exit $LASTEXITCODE
}

$cli = @('-B', '-X', 'utf8', $script, '--ntqq', $Ntqq, '--work', $Work, '--sqlcipher', $Sqlcipher, $Action.ToLowerInvariant())
if ($Action -in @('Analyze', 'Usage', 'Plan')) {
    $cli += @('--folders', $Folders)
}
if ($Action -eq 'Plan') {
    foreach ($id in $Group) { $cli += "--group=$id" }
    foreach ($id in $Friend) { $cli += "--friend=$id" }
}
if ($Action -eq 'Delete') {
    if ($DryRun) { $cli += '--dry-run' }
    if ($Apply) { $cli += '--apply' }
}
if ($Action -eq 'Analyze') {
    $cli += @('--hmac', $Hmac)
    if (-not $PSBoundParameters.ContainsKey('Key')) {
        $secret = Read-Host -Prompt 'Enter the 16-character QQNT database passphrase' -AsSecureString
        $buffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        try {
            $Key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($buffer)
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($buffer)
            $secret.Dispose()
        }
    }
    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $Key | & $python @cli
} else {
    & $python @cli
}
exit $LASTEXITCODE
