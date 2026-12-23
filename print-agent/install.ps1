#Requires -Version 5.1
<#
.SYNOPSIS
  Installs the Chasespot POS print agent on this till PC and registers it to start
  automatically with Windows.

.DESCRIPTION
  Nobody should ever have to run "npm run print-agent" on a till. This script does
  the one-time setup:

    1. makes sure Node.js is available (installs the LTS release with winget if not)
    2. puts the agent in C:\ProgramData\ChasespotPOS\print-agent
    3. installs its dependencies
    4. writes config.json with the two printer names
    5. registers a scheduled task that runs at every boot, restarts on crash and
       has no execution time limit
    6. starts the agent right away

  Run it once per till, from an elevated PowerShell prompt.

.PARAMETER SkipTask
  Stages the agent (download, dependencies, config) without registering the scheduled task and
  without needing admin. Useful for rehearsing the install or for pre-staging a machine.

.PARAMETER CounterPrinterIp
  The counter printer's IP, when you know the address but not the exact Windows queue name.
  The queue on this PC whose TCP/IP port matches is used. Same for -KitchenPrinterIp.

.EXAMPLE
  .\install.ps1 -CounterPrinter "EPSON TM-T20III" -KitchenPrinter "EPSON TM-U220" -AppOrigin "https://pos.example.com"

.EXAMPLE
  # Pick both queues by the printers' own IPs, so a "(Copy 1)" suffix cannot break the match.
  .\install.ps1 -AppOrigin "https://pos.example.com" -CounterPrinterIp 192.168.123.50 -KitchenPrinterIp 192.168.123.100

.EXAMPLE
  # The agent files are not next to this script - fetch them from the deployed app.
  .\install.ps1 -AppOrigin "https://pos.example.com" -CounterPrinter "EPSON TM-T20III" -KitchenPrinter "EPSON TM-U220"

.EXAMPLE
  # Rehearse the download with no task registration and no admin prompt.
  .\install.ps1 -AppOrigin "https://pos.example.com" -SkipTask -InstallDir C:\Temp\agent-test
#>
param(
  [Parameter(Mandatory = $false)][string] $CounterPrinter,
  [Parameter(Mandatory = $false)][string] $KitchenPrinter,
  [Parameter(Mandatory = $false)][string] $CounterPrinterIp,
  [Parameter(Mandatory = $false)][string] $KitchenPrinterIp,
  [Parameter(Mandatory = $false)][string] $AppOrigin,
  [Parameter(Mandatory = $false)][string] $InstallDir = (Join-Path $env:ProgramData 'ChasespotPOS\print-agent'),
  [Parameter(Mandatory = $false)][string] $Token,
  [Parameter(Mandatory = $false)][switch] $NoStart,
  [Parameter(Mandatory = $false)][switch] $SkipTask
)

$ErrorActionPreference = 'Stop'
$taskName = 'ChasespotPOS Print Agent'

function Write-Step($message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Write-Warn($message) { Write-Host "    $message" -ForegroundColor Yellow }

# -- 0. elevation ---------------------------------------------------------
# Only the scheduled task needs admin, so -SkipTask can run unelevated (staging and testing).
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin -and -not $SkipTask) {
  throw 'Run this script from an elevated PowerShell prompt (Run as administrator).'
}

# -- 1. Node.js -----------------------------------------------------------
Write-Step 'Checking Node.js'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Warn 'Node.js not found, installing the LTS release with winget'
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw 'Node.js is missing and winget is unavailable. Install Node.js LTS from https://nodejs.org and re-run.'
  }
  winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
  $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { throw 'Node.js install did not complete. Install it manually and re-run.' }
}
Write-Host "    node: $node"

# -- 2. agent sources -----------------------------------------------------
Write-Step "Installing agent into $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$localAgent = Join-Path $PSScriptRoot 'agent.js'
if (Test-Path $localAgent) {
  Copy-Item (Join-Path $PSScriptRoot 'agent.js') $InstallDir -Force
  Copy-Item (Join-Path $PSScriptRoot 'package.json') $InstallDir -Force
  Write-Host '    copied agent.js from this folder'
}
elseif ($AppOrigin) {
  foreach ($file in @('agent.js', 'package.json')) {
    $url = '{0}/print-agent/{1}' -f $AppOrigin.TrimEnd('/'), $file
    Write-Host "    downloading $url"
    Invoke-WebRequest -Uri $url -OutFile (Join-Path $InstallDir $file) -UseBasicParsing
  }
}
else {
  throw "No agent.js beside this script and no -AppOrigin given. Pass -AppOrigin https://your-deployed-app"
}

# -- 3. dependencies ------------------------------------------------------
Write-Step 'Installing agent dependencies'
Push-Location $InstallDir
try {
  $npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
  if (-not $npm) { $npm = (Get-Command npm -ErrorAction SilentlyContinue).Source }
  if (-not $npm) { throw 'npm not found. Reinstall Node.js LTS and re-run.' }
  & $npm install --omit=dev --no-audit --no-fund --loglevel=error
  if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
}
finally {
  Pop-Location
}

# -- 4. config ------------------------------------------------------------
Write-Step 'Writing config'
$configFile = Join-Path $InstallDir 'config.json'
$config = @{
  port                  = 9101
  host                  = '127.0.0.1'
  token                 = ''
  appOrigins            = @('http://localhost:4200', 'http://127.0.0.1:4200')
  updateUrl             = ''
  updateIntervalMinutes = 30
  renderTimeoutMs       = 30000
  printers              = @{
    counter = @{ name = ''; label = 'Counter printer' }
    kitchen = @{ name = ''; label = 'Kitchen printer' }
  }
  page                  = @{ width = '80mm'; margin = '0mm' }
}

if (Test-Path $configFile) {
  # Windows PowerShell 5.1 has no ConvertFrom-Json -AsHashtable, so copy the known fields.
  $existing = Get-Content $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($existing.port) { $config.port = $existing.port }
  if ($existing.host) { $config.host = $existing.host }
  if ($existing.token) { $config.token = $existing.token }
  if ($existing.appOrigins) { $config.appOrigins = @($existing.appOrigins) }
  if ($existing.updateUrl) { $config.updateUrl = $existing.updateUrl }
  if ($existing.updateIntervalMinutes) { $config.updateIntervalMinutes = $existing.updateIntervalMinutes }
  if ($existing.page.width) { $config.page.width = $existing.page.width }
  if ($existing.page.margin) { $config.page.margin = $existing.page.margin }
  if ($existing.printers.counter.name) { $config.printers.counter.name = $existing.printers.counter.name }
  if ($existing.printers.kitchen.name) { $config.printers.kitchen.name = $existing.printers.kitchen.name }
  Write-Host '    kept the existing config.json'
}

if ($CounterPrinter) { $config.printers.counter.name = $CounterPrinter }
if ($KitchenPrinter) { $config.printers.kitchen.name = $KitchenPrinter }
if ($Token) { $config.token = $Token }
if ($AppOrigin) {
  $origin = $AppOrigin.TrimEnd('/')
  if ($config.appOrigins -notcontains $origin) { $config.appOrigins += $origin }

  # Browsers load the app with or without "www", and a single rejected origin sends every
  # job to the print dialog, so allow both spellings up front.
  $uri = [System.Uri]$origin
  if ($uri.Host -ne 'localhost' -and $uri.Host -ne '127.0.0.1') {
    $altHost = if ($uri.Host.StartsWith('www.')) { $uri.Host.Substring(4) } else { "www.$($uri.Host)" }
    $alt = '{0}://{1}' -f $uri.Scheme, $altHost
    if ($config.appOrigins -notcontains $alt) { $config.appOrigins += $alt }
    Write-Host "    allowed origins: $($config.appOrigins -join ', ')"
  }

  # Lets the till pull future agent versions from the deployed app on its own.
  $config.updateUrl = $origin
}

# -- 4a. resolve queues ---------------------------------------------------
# A till often has several queues for the same printer model ("Xprinter XP-80" and
# "Xprinter XP-80(Copy 1)" pointing at two different addresses), so a name that looks
# right can silently feed the wrong hardware. Resolving by the printer's own IP is
# unambiguous, and every queue is reported with its address when a name cannot be found.
function Get-QueueAddresses {
  foreach ($printer in Get-Printer) {
    $port = Get-PrinterPort -Name $printer.PortName -ErrorAction SilentlyContinue
    [pscustomobject]@{
      Printer = $printer.Name
      Port    = $printer.PortName
      Address = if ($port) { $port.PrinterHostAddress } else { '' }
    }
  }
}

function Resolve-QueueByIp([string] $address) {
  if (-not $address) { return $null }
  foreach ($queue in Get-QueueAddresses) {
    if ($queue.Address -eq $address) { return $queue.Printer }
  }
  return $null
}

$ipPattern = '^\d{1,3}(\.\d{1,3}){3}$'

foreach ($target in @('counter', 'kitchen')) {
  $ipParam = if ($target -eq 'counter') { $CounterPrinterIp } else { $KitchenPrinterIp }
  $current = $config.printers[$target].name

  # Accept an address pasted into -CounterPrinter / -KitchenPrinter as well.
  if (-not $ipParam -and $current -match $ipPattern) { $ipParam = $current; $current = '' }

  if ($ipParam) {
    $resolved = Resolve-QueueByIp $ipParam
    if ($resolved) {
      $config.printers[$target].name = $resolved
      Write-Host "    $target printer $ipParam -> queue '$resolved'"
    }
    else {
      Write-Warn "No Windows queue on this PC points at $ipParam ($target printer)."
      Write-Warn "Add it once: Printers -> Add printer -> Add manually -> TCP/IP port -> $ipParam"
    }
  }
}

# Write UTF-8 explicitly without a BOM. Set-Content -Encoding UTF8 adds one on PowerShell 5.1
# and the JSON parser in the agent rejects a leading BOM.
$json = $config | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($configFile, $json, (New-Object System.Text.UTF8Encoding($false)))

# A misspelled or absent queue is the most common reason a till prints nothing, and the agent
# only discovers it at print time, so check it here while the operator is still watching.
$knownQueues = @(Get-Printer | Select-Object -ExpandProperty Name)
$problems = @()
foreach ($target in @('counter', 'kitchen')) {
  $name = $config.printers[$target].name
  if (-not $name) { $problems += "$target printer has no queue name" }
  elseif ($knownQueues -notcontains $name) { $problems += "$target printer '$name' is not a queue on this PC" }
}

if ($problems.Count) {
  Write-Warn 'These configured printers cannot print:'
  $problems | ForEach-Object { Write-Warn "  - $_" }
  # One queue per line, printed with Write-Host rather than Format-Table: a table puts the
  # widest column first, and in a narrow console that truncates the printer name itself -
  # which is the one field the operator needs to copy exactly.
  Write-Warn 'Windows queues on this PC, and the address each one points at:'
  foreach ($queue in Get-QueueAddresses) {
    $where = if ($queue.Address) { $queue.Address } else { "port $($queue.Port)" }
    Write-Warn ("  '{0}'  ->  {1}" -f $queue.Printer, $where)
  }
  Write-Warn 'Fix with -CounterPrinter / -KitchenPrinter, or pass -CounterPrinterIp / -KitchenPrinterIp.'
}

# Without a deployed origin the cloud app is rejected and everything silently falls back to
# the print dialog, where one printer serves every job. Worth shouting about.
$hasDeployedOrigin = $false
foreach ($o in $config.appOrigins) {
  if ($o -notlike 'http://localhost*' -and $o -notlike 'http://127.0.0.1*') { $hasDeployedOrigin = $true }
}
if (-not $hasDeployedOrigin) {
  Write-Warn 'No deployed app origin in appOrigins.'
  Write-Warn 'The app at your real URL will be rejected and every job will print through the'
  Write-Warn 'browser dialog, all on whichever printer that dialog defaults to.'
  Write-Warn 'Re-run with: -AppOrigin https://your-deployed-app'
}

# -- 5. scheduled task ----------------------------------------------------
if ($SkipTask) {
  Write-Warn "Skipping task registration (-SkipTask). Start it manually with: node `"$(Join-Path $InstallDir 'agent.js')`""
  $NoStart = $true
}
else {
  Write-Step "Registering scheduled task '$taskName'"
  $action = New-ScheduledTaskAction -Execute $node -Argument "`"$(Join-Path $InstallDir 'agent.js')`"" -WorkingDirectory $InstallDir

  # At startup alone is not a supervisor. A task whose process exits - which a self update
  # does deliberately - counts as finished and Windows never starts it again, so the till
  # silently loses printing until someone notices. Repeating every minute makes the task
  # look at the agent continuously: running instances are ignored (MultipleInstances
  # IgnoreNew), a missing one is started within a minute, whatever ended it.
  # No -RepetitionDuration on purpose. Any duration, even [TimeSpan]::MaxValue, is serialised
  # into the task XML (P99999999DT23H59M59S) and rejected by the scheduler with
  # "a value which is incorrectly formatted or out of range" (0x80041318). Omitting it is how
  # "repeat indefinitely" is actually expressed, and that is the form Windows accepts.
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $repetition = New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 1)
  $trigger.Repetition = $repetition.Repetition

  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

  $taskDescription = 'Local print bridge for the Chasespot POS till. Sends receipts and kitchen tickets to their own printers.'
  $registered = $false

  try {
    Register-ScheduledTask `
      -TaskName $taskName `
      -Action $action `
      -Trigger $trigger `
      -Principal $principal `
      -Settings $settings `
      -Description $taskDescription `
      -Force `
      -ErrorAction Stop | Out-Null
    $registered = $true
    Write-Host '    registered, restarts the agent every minute if it is not running'
  }
  catch {
    # A supervised task is the goal, an unsupervised one still beats no printing at all,
    # so fall back to a plain startup task and say so instead of reporting success.
    Write-Warn "registration with the restart trigger failed: $($_.Exception.Message)"
    Write-Warn 'falling back to a startup only task, which will NOT restart the agent if it exits'
    try {
      Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger (New-ScheduledTaskTrigger -AtStartup) `
        -Principal $principal `
        -Settings $settings `
        -Description $taskDescription `
        -Force `
        -ErrorAction Stop | Out-Null
      $registered = $true
    }
    catch {
      Write-Warn "could not register the task: $($_.Exception.Message)"
      Write-Warn 'files and config are in place; re-run this script from an elevated prompt'
    }
  }

  if ($registered -and -not $NoStart) {
    Write-Step 'Starting the agent'
    # A running agent only knows the config it read at startup, and Start-ScheduledTask is
    # ignored while the task is already running. Without this stop, new printer names are
    # written to config.json and the old ones keep being used - which looks exactly like the
    # setting not being applied.
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing -and $existing.State -eq 'Running') {
      Stop-ScheduledTask -TaskName $taskName
      Start-Sleep -Seconds 1
    }
    Start-ScheduledTask -TaskName $taskName
    Start-Sleep -Seconds 2
  }
}

# -- 6. verify ------------------------------------------------------------
if (-not $SkipTask) {
  Write-Step 'Health check'
  try {
    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:9101/health' -TimeoutSec 10
    Write-Host "    agent v$($health.version) up - counter='$($health.printers.counter)' kitchen='$($health.printers.kitchen)'" -ForegroundColor Green
    if (-not $health.printers.counter -or -not $health.printers.kitchen) {
      Write-Warn 'One printer still has no name - printing will fall back to the browser dialog until you set it.'
    }
    # The agent reports what it actually loaded, so a mismatch means an older instance is
    # still serving the previous names: config.json alone is not proof.
    if ($health.printers.counter -ne $config.printers.counter.name -or
        $health.printers.kitchen -ne $config.printers.kitchen.name) {
      Write-Warn 'The running agent has different printer names than config.json:'
      Write-Warn "  config.json: counter='$($config.printers.counter.name)' kitchen='$($config.printers.kitchen.name)'"
      Write-Warn "  running:     counter='$($health.printers.counter)' kitchen='$($health.printers.kitchen)'"
      Write-Warn "Restart it: Stop-ScheduledTask -TaskName '$taskName'; Start-ScheduledTask -TaskName '$taskName'"
    }
  }
  catch {
    Write-Warn "agent did not answer: $($_.Exception.Message)"
    Write-Warn "Check the log: $InstallDir\print-agent.log"
  }
}

Write-Host ''
if ($SkipTask) {
  Write-Host 'Done. Files and dependencies are in place; no scheduled task was registered (-SkipTask).' -ForegroundColor Green
}
elseif ($registered) {
  Write-Host 'Done. The agent runs under a scheduled task that restarts it within a minute.' -ForegroundColor Green
}
else {
  Write-Host 'Not finished: the scheduled task could not be registered.' -ForegroundColor Yellow
  Write-Host 'Files and config are in place, but nothing keeps the agent running. Re-run from an elevated prompt.' -ForegroundColor Yellow
}
Write-Host "Log:    $InstallDir\print-agent.log"
Write-Host "Config: $configFile"
