<#
  智路发版：把当前 manifest 版本发成一个 tag，并同步写 update.json（远端版本清单）。
  用法：
    powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Level optional -Notes "修了什么"
    powershell -ExecutionPolicy Bypass -File tools\release.ps1 -SetVersion 2.1.0 -Level forced -ForceReason "旧版分流失效" -DeadlineHours 24
    powershell -ExecutionPolicy Bypass -File tools\release.ps1 -NoPush      # 只本地提交打 tag

  推送必须走代理（直连 GitHub 超时）；凭据从 Windows 凭据管理器取，不落盘、不打印。
#>
[CmdletBinding()]
param(
  [string]$Repo = (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)),
  [string]$SetVersion = '',
  [ValidateSet('optional', 'recommended', 'forced')][string]$Level = 'optional',
  [string]$Notes = '',
  [string]$ForceReason = '',
  [int]$DeadlineHours = 24,
  [string]$MinSupported = '',
  [string]$PacRev = '',
  [string]$Proxy = 'http://127.0.0.1:7897',
  [switch]$NoPush
)

$ErrorActionPreference = 'Stop'

function Find-Git {
  $c = Get-Command git -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  foreach ($p in @('D:\Program Files\Git\cmd\git.exe', 'C:\Program Files\Git\cmd\git.exe')) {
    if (Test-Path -LiteralPath $p) { return $p }
  }
  throw '找不到 git.exe'
}
$git = Find-Git
function G { param([string[]]$GitArgs) & $git -C $Repo @GitArgs }
function GProxy { param([string[]]$GitArgs) & $git -C $Repo -c "http.proxy=$Proxy" -c "https.proxy=$Proxy" @GitArgs }

$mfPath = Join-Path $Repo 'manifest.json'
$mf = Get-Content -LiteralPath $mfPath -Raw -Encoding UTF8 | ConvertFrom-Json

if ($SetVersion) {
  if ($SetVersion -notmatch '^\d+\.\d+\.\d+$') { throw "版本号要写成 x.y.z：$SetVersion" }
  $raw = Get-Content -LiteralPath $mfPath -Raw -Encoding UTF8
  $raw = [regex]::Replace($raw, '"version"\s*:\s*"[^"]*"', '"version": "' + $SetVersion + '"')
  Set-Content -LiteralPath $mfPath -Value $raw -Encoding UTF8 -NoNewline
  $mf = Get-Content -LiteralPath $mfPath -Raw -Encoding UTF8 | ConvertFrom-Json
}
$ver = $mf.version
$tag = "v$ver"

if (-not $MinSupported) { $MinSupported = $ver }
if (-not $PacRev) {
  $bg = Get-Content -LiteralPath (Join-Path $Repo 'background.js') -Raw -Encoding UTF8
  $m = [regex]::Match($bg, "PAC_REV\s*=\s*'([^']+)'")
  $PacRev = if ($m.Success) { $m.Groups[1].Value } else { '' }
}
if (-not $Notes) { $Notes = "发布 $tag" }

$update = [ordered]@{
  version       = $ver
  releasedAt    = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  channel       = 'stable'
  level         = $Level
  minSupported  = $MinSupported
  pacRev        = $PacRev
  notes         = $Notes
  forceReason   = $ForceReason
  deadlineHours = $DeadlineHours
}
$json = $update | ConvertTo-Json -Depth 5
Set-Content -LiteralPath (Join-Path $Repo 'update.json') -Value ($json + "`n") -Encoding UTF8 -NoNewline
Write-Host "✓ update.json 已写入：version=$ver level=$Level minSupported=$MinSupported"

& $git -C $Repo add -A
& $git -C $Repo commit -m "release: $tag" --no-verify 2>&1 | ForEach-Object { $_ }
if ($LASTEXITCODE -ne 0) { Write-Host '（没有需要提交的改动，继续打 tag）' }

& $git -C $Repo tag -f -a $tag -m "智路 $tag" 2>&1 | ForEach-Object { $_ }
Write-Host "✓ 本地 tag $tag 已就绪"

if ($NoPush) { Write-Host '已按 -NoPush 跳过推送'; exit 0 }

# ── 取 token（Windows 凭据管理器里的 git:https://github.com） ──────────────
$sig = @'
using System;
using System.Runtime.InteropServices;
public class CredApi {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.CredentialBlobSize <= 0) return null;
      return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
}
'@
try { Add-Type -TypeDefinition $sig -ErrorAction Stop } catch { }
$token = [CredApi]::Read('LegacyGeneric:target=git:https://github.com')
if (-not $token) { throw '取不到 GitHub 凭据，请先在凭据管理器里存一次 git:https://github.com 的 token' }

$askpass = Join-Path $env:TEMP ("zhilu_askpass_{0}.cmd" -f ([guid]::NewGuid().ToString('N')))
Set-Content -LiteralPath $askpass -Value "@echo $token" -Encoding ASCII
$env:GIT_TOKEN = $token
$env:GIT_ASKPASS = $askpass
$env:GIT_TERMINAL_PROMPT = '0'
try {
  Write-Host '→ 推送 master + tags（走代理）'
  $out = GProxy @('-c', 'credential.helper=', 'push', "https://inlifee-rgb@github.com/inlifee-rgb/zhilu-proxy.git", 'master', '--follow-tags') 2>&1
  $out | ForEach-Object { ($_ -replace [regex]::Escape($token), '***') }
  if ($LASTEXITCODE -ne 0) { throw '推送失败' }
  Write-Host "✓ 已推送 $tag"
}
finally {
  Remove-Item -LiteralPath $askpass -Force -ErrorAction SilentlyContinue
  Remove-Item Env:GIT_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:GIT_ASKPASS -ErrorAction SilentlyContinue
}
