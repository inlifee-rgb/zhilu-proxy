<#
  给智路装一个每 15 分钟自动换文件的计划任务（可选，但不装就只能手动点 ↺）。
  只登记任务，不改任何网络设置。
  用法：
    powershell -ExecutionPolicy Bypass -File tools\install-updater-task.ps1            # 安装/重装
    powershell -ExecutionPolicy Bypass -File tools\install-updater-task.ps1 -Uninstall # 卸载
    powershell -ExecutionPolicy Bypass -File tools\install-updater-task.ps1 -EveryMinutes 30
#>
[CmdletBinding()]
param(
  [string]$Repo = (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)),
  [int]$EveryMinutes = 15,
  [string]$TaskName = 'ZhiluUpdater',
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

if ($Uninstall) {
  schtasks /Delete /TN $TaskName /F 2>&1 | ForEach-Object { $_ }
  Write-Host "✓ 已移除计划任务 $TaskName"
  exit 0
}

$script = Join-Path $Repo 'tools\zhilu-updater.ps1'
if (-not (Test-Path -LiteralPath $script)) { throw "找不到 $script" }

$pwsh = (Get-Command pwsh -ErrorAction SilentlyContinue)
$exe = if ($pwsh) { $pwsh.Source } else { 'powershell.exe' }
$tr = '"{0}" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{1}" -Quiet' -f $exe, $script

schtasks /Create /TN $TaskName /SC MINUTE /MO $EveryMinutes /TR $tr /F /RL LIMITED 2>&1 | ForEach-Object { $_ }
if ($LASTEXITCODE -ne 0) { throw '创建计划任务失败' }
Write-Host "✓ 每 $EveryMinutes 分钟检查一次更新（任务名 $TaskName）"
Write-Host '  立即跑一次：schtasks /Run /TN ' $TaskName
