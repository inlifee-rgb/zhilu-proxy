<#
  智路更新器：把本地代码换到 GitHub 上的最新 tag，扩展自己负责重载。
  Chrome 对「未打包扩展」不会自动更新也不会自动重载，所以分工是：
    本脚本 = 换磁盘上的文件；扩展里的版本守卫 = 换完后 chrome.runtime.reload()

  用法：
    powershell -ExecutionPolicy Bypass -File tools\zhilu-updater.ps1
    powershell -ExecutionPolicy Bypass -File tools\zhilu-updater.ps1 -Tag v2.1.0
    powershell -ExecutionPolicy Bypass -File tools\zhilu-updater.ps1 -Track master

  退出码：0 已是最新 / 10 已更新 / 3 校验失败已回滚 / 1 其它错误
#>
[CmdletBinding()]
param(
  [string]$Repo = (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)),
  [string]$Tag = 'latest',
  [ValidateSet('tag', 'master')][string]$Track = 'tag',
  [string]$Proxy = 'http://127.0.0.1:7897',
  [string]$Git = '',
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$logDir = Join-Path $Repo 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
$logFile = Join-Path $logDir 'updater.log'

function Log([string]$msg) {
  $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  if (-not $Quiet) { Write-Host $line }
}

function Find-Git {
  if ($Git -and (Test-Path -LiteralPath $Git)) { return $Git }
  $c = Get-Command git -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  foreach ($p in @('D:\Program Files\Git\cmd\git.exe', 'C:\Program Files\Git\cmd\git.exe',
                   "$env:LOCALAPPDATA\Programs\Git\cmd\git.exe")) {
    if (Test-Path -LiteralPath $p) { return $p }
  }
  throw '找不到 git.exe，请用 -Git 指定路径'
}

function Git-Run {
  param([string[]]$GitArgs)
  $all = @('-C', $Repo, '-c', "http.proxy=$Proxy", '-c', "https.proxy=$Proxy") + $GitArgs
  $out = & $script:gitExe @all 2>&1
  return @{ code = $LASTEXITCODE; out = ($out -join "`n").Trim() }
}

try {
  $script:gitExe = Find-Git
  Log '── 开始检查更新 ──'

  if (-not (Test-Path -LiteralPath (Join-Path $Repo 'manifest.json'))) {
    Log "✗ $Repo 不是智路扩展目录"; exit 1
  }

  $before = (Git-Run @('rev-parse', 'HEAD')).out
  $beforeShort = if ($before.Length -ge 7) { $before.Substring(0, 7) } else { $before }

  # 直连 GitHub 会超时，抓取统一走本地代理
  Log "git fetch --tags（代理 $Proxy）"
  $fetch = Git-Run @('fetch', '--tags', '--prune', '--force', 'origin')
  if ($fetch.code -ne 0) {
    Log ("✗ 拉取失败（检查代理是否在跑）：" + ($fetch.out -replace '\s+', ' '))
    exit 1
  }

  if ($Track -eq 'master') {
    $target = 'origin/master'
    $targetLabel = 'origin/master'
  } elseif ($Tag -ne 'latest') {
    $target = $Tag
    $targetLabel = $Tag
  } else {
    $tags = (Git-Run @('for-each-ref', '--sort=-v:refname', '--format=%(refname:short)', 'refs/tags')).out
    $target = ($tags -split "`n" | Where-Object { $_ -match '^v?\d+\.\d+\.\d+' } | Select-Object -First 1)
    if (-not $target) { Log '✗ 远端没有任何版本 tag'; exit 1 }
    $targetLabel = $target
  }

  # tag 是 annotated 对象，要 ^{commit} 才是真正的提交
  $targetSha = (Git-Run @('rev-parse', "$target^{commit}")).out
  if ($targetSha -eq $before) {
    Log "✓ 已在最新（$targetLabel / $beforeShort），无需动作"
    exit 0
  }
  Log "发现新版本 $targetLabel ($($targetSha.Substring(0,[Math]::Min(7,$targetSha.Length))))，当前 $beforeShort"

  # 本地有未提交改动先存到 refs/zhilu-backup/<时间戳>，不丢东西
  $dirty = (Git-Run @('status', '--porcelain')).out
  if ($dirty) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $stashSha = (Git-Run @('stash', 'create')).out
    if ($stashSha) {
      Git-Run @('update-ref', "refs/zhilu-backup/$stamp", $stashSha) | Out-Null
      Log "本地改动已备份到 refs/zhilu-backup/$stamp"
    }
  }

  # 换文件：优先留在当前分支上（reset --hard 到目标提交），这样之后的发版流程还在分支上；
  # 如果有本地未推送的提交就退成游离 HEAD，绝不吞掉本地提交。
  $branch = (Git-Run @('symbolic-ref', '--short', '-q', 'HEAD')).out
  $switched = $false
  if ($branch) {
    $ahead = (Git-Run @('rev-list', '--count', "origin/$branch..HEAD")).out
    if ($ahead -eq '0') {
      $co = Git-Run @('checkout', '--force', $branch)
      if ($co.code -eq 0) {
        $rs = Git-Run @('reset', '--hard', $targetSha)
        if ($rs.code -eq 0) { $switched = $true }
        else { Log ('⚠ reset 失败，改用游离 HEAD：' + ($rs.out -replace '\s+', ' ')) }
      }
    } else {
      Log "⚠ 本地分支 $branch 有 $ahead 个未推送提交，改用游离 HEAD 换文件（不动你的提交）"
    }
  }
  if (-not $switched) {
    $co = Git-Run @('-c', 'advice.detachedHead=false', 'checkout', '--force', '--detach', $target)
    if ($co.code -ne 0) { Log ('✗ checkout 失败：' + ($co.out -replace '\s+', ' ')); exit 1 }
  }

  # 校验：manifest 版本必须和 tag 对得上，对不上就回滚，绝不把坏代码留在原地
  function Undo {
    if ($switched -and $branch) { Git-Run @('reset', '--hard', $before) | Out-Null }
    else { Git-Run @('checkout', '--force', '--detach', $before) | Out-Null }
  }
  $manifest = Get-Content -LiteralPath (Join-Path $Repo 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $want = ($targetLabel -replace '^v', '')
  if ($Track -eq 'tag' -and $manifest.version -ne $want) {
    Log "✗ 校验失败：manifest=$($manifest.version) 而 tag=$want，回滚到 $beforeShort"
    Undo
    exit 3
  }
  if (-not (Test-Path -LiteralPath (Join-Path $Repo 'background.js'))) {
    Log '✗ 校验失败：background.js 不见了，回滚'
    Undo
    exit 3
  }

  Log "✓ 已换到 $targetLabel （manifest $($manifest.version)）——扩展会在下次自检时 reload"
  exit 10
}
catch {
  Log ('✗ 异常：' + $_.Exception.Message)
  exit 1
}
