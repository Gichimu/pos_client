#Requires -Version 5.1
<#
.SYNOPSIS
  Finds out why receipts and kitchen tickets are landing on the wrong printer on this PC.

.DESCRIPTION
  Run this ON THE POS COMPUTER - the machine with the printers and the browser. It checks,
  in the order things actually break, everything that must be true for the counter receipt
  and the kitchen ticket to reach their own printers:

    1. the print agent is running and answering on 127.0.0.1:9101
    2. both printer queues are configured and exist on this PC
    3. the address each queue points at answers (or its USB device is attached)
    4. the app's origin is allowed, so the browser is not rejected
    5. the scheduled task that keeps the agent running is registered

  Every failure prints the command that fixes it. Nothing is changed by this script
  unless you pass -SendTestTicket, which prints one sheet.

.PARAMETER AppOrigin
  The origin the POS app is opened at, e.g. https://chasespot.biz. Checked against the
  agent's allowed origins, because a rejected origin silently sends every job to the
  print dialog and therefore to the default printer.

.PARAMETER SendTestTicket
  Prints one diagnostic sheet to the kitchen printer, then tells you which address it went
  to. Use it to confirm the kitchen printer is reached through that queue.

.EXAMPLE
  .\diagnose.ps1 -AppOrigin https://chasespot.biz

.EXAMPLE
  .\diagnose.ps1 -AppOrigin https://chasespot.biz -SendTestTicket
#>
param(
  [Parameter(Mandatory = $false)][string] $AppOrigin,
  [Parameter(Mandatory = $false)][string] $AgentUrl = 'http://127.0.0.1:9101',
  [Parameter(Mandatory = $false)][switch] $SendTestTicket
)

$ErrorActionPreference = 'Continue'
$script:failures = New-Object System.Collections.ArrayList

function Write-Verdict {
  param(
    [string] $Check,
    [bool]   $Ok,
    [string] $Detail,
    [string] $Fix
  )
  if ($Ok) {
    Write-Host "[ PASS ] $Check" -ForegroundColor Green
  }
  else {
    Write-Host "[ FAIL ] $Check" -ForegroundColor Red
    [void]$script:failures.Add($Check)
  }
  if ($Detail) { Write-Host "         $Detail" -ForegroundColor Gray }
  if (-not $Ok -and $Fix) { Write-Host "         fix: $Fix" -ForegroundColor Yellow }
}

function Get-QueueAddress([string] $queueName) {
  $printer = Get-Printer -Name $queueName -ErrorAction SilentlyContinue
  if (-not $printer) { return $null }
  $port = Get-PrinterPort -Name $printer.PortName -ErrorAction SilentlyContinue
  return [pscustomobject]@{
    Printer = $printer.Name
    Port    = $printer.PortName
    Address = if ($port) { $port.PrinterHostAddress } else { '' }
  }
}

$ipPattern = '^\d{1,3}(\.\d{1,3}){3}$'

Write-Host ''
Write-Host 'Chasespot POS print path diagnosis' -ForegroundColor Cyan
Write-Host "  machine: $env:COMPUTERNAME"
Write-Host "  agent:   $AgentUrl"
if ($AppOrigin) { Write-Host "  app:     $AppOrigin" }
Write-Host ''

# -- 1. is the agent running here -----------------------------------------
# Read the task first: "not answering" has two very different causes, and calling an
# installed-but-stopped agent "not installed" sends people down the wrong path.
$task = Get-ScheduledTask -TaskName 'ChasespotPOS Print Agent' -ErrorAction SilentlyContinue

$health = $null
$config = $null
try {
  $health = Invoke-RestMethod -Uri "$AgentUrl/health" -TimeoutSec 5
  Write-Verdict 'agent answers on this PC' $true "agent v$($health.version), browser: $($health.browser)" ''
}
catch {
  if ($task) {
    Write-Verdict 'agent answers on this PC' $false `
      "installed as a scheduled task (state $($task.State)) but nothing is listening on $AgentUrl" `
      "Start-ScheduledTask -TaskName 'ChasespotPOS Print Agent'"
  }
  else {
    Write-Verdict 'agent answers on this PC' $false "nothing answered at $AgentUrl and no scheduled task exists" `
      'install it on THIS computer (the one with the printers and the browser), see print-agent/README.md'
  }
}

# -- 2. are both queues configured and present ----------------------------
$configured = @{}
if ($health) {
  $configured['counter'] = $health.printers.counter
  $configured['kitchen'] = $health.printers.kitchen

  foreach ($target in @('counter', 'kitchen')) {
    $name = $configured[$target]
    if (-not $name) {
      Write-Verdict "$target printer is configured" $false 'the agent has no queue name for it' `
        "PUT $AgentUrl/config with printers.$target.name, or re-run install.ps1"
      continue
    }
    $queue = Get-QueueAddress $name
    if (-not $queue) {
      Write-Verdict "$target printer queue '$name' exists" $false 'no queue with that name on this PC' `
        're-run install.ps1 with the name below, or -CounterPrinterIp / -KitchenPrinterIp to pick by address'

      # Printed once, as plain lines: a table truncates the one field that has to be copied
      # exactly, and that is how a wrong name survives three install attempts.
      if (-not $script:listedQueues) {
        $script:listedQueues = $true
        Write-Host '         queues on this PC (copy the name exactly, quotes included in text not in the argument):' -ForegroundColor Gray
        foreach ($printer in Get-Printer) {
          $port = Get-PrinterPort -Name $printer.PortName -ErrorAction SilentlyContinue
          $where = if ($port -and $port.PrinterHostAddress) { $port.PrinterHostAddress } else { "port $($printer.PortName)" }
          Write-Host ("           '{0}'  ->  {1}" -f $printer.Name, $where) -ForegroundColor Gray
        }
      }
    }
    else {
      Write-Verdict "$target printer queue '$name' exists" $true "port $($queue.Port), address $($queue.Address)" ''
    }
  }
}
else {
  Write-Host '[ SKIP ] printer queues not checked, the agent is not answering' -ForegroundColor DarkGray
}

# -- 3. does the address behind each queue answer -------------------------
if ($health) {
  $hardware = @(Get-PnpDevice -Class Printer -ErrorAction SilentlyContinue)
  foreach ($target in @('counter', 'kitchen')) {
    $name = $configured[$target]
    if (-not $name) { continue }
    $queue = Get-QueueAddress $name
    if (-not $queue) { continue }

    if ($queue.Address -match $ipPattern) {
      $reachable = Test-NetConnection -ComputerName $queue.Address -Port 9100 -InformationLevel Quiet -WarningAction SilentlyContinue
      if ($reachable) {
        Write-Verdict "$target printer answers at $($queue.Address)" $true 'TCP 9100 open' ''
      }
      else {
        Write-Verdict "$target printer answers at $($queue.Address)" $false `
          'TCP 9100 closed: wrong IP, printer off, or on another subnet' `
          "re-point the queue to the printer's real IP (Get-Printer tells you what it uses now)"
      }
    }
    elseif ($queue.Port -like 'USB*' -or $queue.Port -like 'PORTPROMPT*') {
      if ($hardware.Count -gt 0) {
        $names = (@($hardware | ForEach-Object { $_.FriendlyName }) -join ', ')
        Write-Verdict "$target printer hardware is attached" $true $names ''
      }
      else {
        Write-Verdict "$target printer hardware is attached" $false `
          "queue uses local port $($queue.Port) but Windows sees no printer hardware" `
          'plug the printer in and power it on; its queued jobs will then print'
      }
    }
  }
}

# -- 4. origin allowlist --------------------------------------------------
if ($health) {
  try {
    $config = (Invoke-RestMethod -Uri "$AgentUrl/config" -TimeoutSec 5).config
    $origins = @($config.appOrigins)
    $deployed = @($origins | Where-Object { $_ -notlike 'http://localhost*' -and $_ -notlike 'http://127.0.0.1*' })
    if ($deployed.Count -eq 0) {
      Write-Verdict 'the app origin is allowed' $false 'only localhost origins are allowed, so the deployed app is rejected' `
        "add yours: re-run install.ps1 -AppOrigin https://your-app"
    }
    elseif ($AppOrigin) {
      $match = $origins -contains $AppOrigin.TrimEnd('/')
      Write-Verdict "the app origin $AppOrigin is allowed" $match "allowed: $($origins -join ', ')" `
        "add it: re-run install.ps1 -AppOrigin $AppOrigin"
    }
    else {
      Write-Verdict 'a deployed app origin is allowed' $true "allowed: $($origins -join ', ')" ''
    }
  }
  catch {
    Write-Host '[ SKIP ] origin allowlist not read' -ForegroundColor DarkGray
  }
}

# -- 5. does anything keep the agent running ------------------------------
if ($task) {
  $info = $task | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue
  $repeats = @($task.Triggers | Where-Object { $_.Repetition -and $_.Repetition.Interval })
  if ($repeats.Count -gt 0) {
    Write-Verdict 'agent is supervised' $true `
      "task state $($task.State), restarts every $($repeats[0].Repetition.Interval), last result $($info.LastTaskResult)" ''
  }
  else {
    Write-Verdict 'agent is supervised' $false `
      "task state $($task.State), but it has no repeat trigger: once the agent exits it is never restarted" `
      're-run install.ps1 (1.2.0 or later) so the task restarts it within a minute'
  }
}
else {
  Write-Verdict 'agent is supervised' $false 'scheduled task is not registered, so the agent dies with the session' `
    're-run install.ps1 from an elevated prompt'
}

# -- 6. optional test sheet ----------------------------------------------
if ($SendTestTicket -and $health) {
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  $html = @"
<html><head><meta charset="utf-8"><style>
body{font-family:'Courier New',monospace;font-size:12px;margin:0;padding:4px;width:72mm}
h1{font-size:14px;text-align:center;margin:0 0 6px}
p{margin:2px 0;text-align:center}
</style></head><body>
<h1>DIAGNOSTIC TICKET</h1>
<p>**************************</p>
<p>$stamp</p>
<p>$env:COMPUTERNAME</p>
<p>queue: $($configured['kitchen'])</p>
<p>**************************</p>
</body></html>
"@
  $payload = @{
    target    = 'kitchen'
    documents = @(@{ title = 'Diagnostic ticket'; html = $html })
  } | ConvertTo-Json -Depth 5

  try {
    $response = Invoke-RestMethod -Uri "$AgentUrl/print" -Method Post -Body $payload -ContentType 'application/json' -TimeoutSec 45
    if ($response.ok) {
      Write-Verdict 'kitchen test ticket accepted by the agent' $true 'paper should appear at the kitchen printer now' ''
    }
    else {
      Write-Verdict 'kitchen test ticket accepted by the agent' $false "$($response.error)" 'fix the failing check above, then re-run'
    }
  }
  catch {
    Write-Verdict 'kitchen test ticket accepted by the agent' $false $_.Exception.Message 'see the checks above'
  }
}

# -- 7. what the agent has actually been asked to do ---------------------
$logPath = 'C:\ProgramData\ChasespotPOS\print-agent\print-agent.log'
if (Test-Path $logPath) {
  Write-Host ''
  Write-Host "Last requests in $logPath" -ForegroundColor Cyan
  Get-Content $logPath -Tail 12 | ForEach-Object { Write-Host "  $_" -ForegroundColor Gray }
}

Write-Host ''
if ($script:failures.Count -eq 0) {
  Write-Host 'All checks passed. If paper still comes out of one printer, the app on this PC is' -ForegroundColor Green
  Write-Host 'not the deployed build: open the browser console and look for [print-agent] warnings.' -ForegroundColor Green
}
else {
  Write-Host "Verdict: $($script:failures.Count) check(s) failed - fix the ones marked fix above, in order." -ForegroundColor Yellow
  Write-Host 'Each one alone is enough to send every job to the default printer.' -ForegroundColor Yellow
}
Write-Host ''
