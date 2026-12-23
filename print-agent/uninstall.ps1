#Requires -Version 5.1
<#
.SYNOPSIS
  Removes the Chasespot POS print agent from this PC.

.EXAMPLE
  .\uninstall.ps1

.EXAMPLE
  .\uninstall.ps1 -KeepConfig
#>
param(
  [Parameter(Mandatory = $false)][string] $InstallDir = (Join-Path $env:ProgramData 'ChasespotPOS\print-agent'),
  [Parameter(Mandatory = $false)][switch] $KeepConfig
)

$ErrorActionPreference = 'Stop'
$taskName = 'ChasespotPOS Print Agent'

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) { throw 'Run this from an elevated PowerShell prompt.' }

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  Write-Host "Stopping and removing task '$taskName'"
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
else {
  Write-Host "Task '$taskName' was not registered."
}

# Give the process a moment to exit before touching its folder.
Start-Sleep -Seconds 1

if (Test-Path $InstallDir) {
  if ($KeepConfig) {
    Get-ChildItem $InstallDir -Exclude 'config.json', 'print-agent.log' | Remove-Item -Recurse -Force
    Write-Host "Removed agent files, kept $InstallDir\config.json"
  }
  else {
    Remove-Item $InstallDir -Recurse -Force
    Write-Host "Removed $InstallDir"
  }
}

Write-Host 'Print agent uninstalled. Receipts fall back to the browser print dialog.' -ForegroundColor Green
