# Print agent

Sends the counter receipt and the kitchen ticket straight to two named printers, so
neither goes through the browser print dialog.

```
  Chrome (cloud app)                 till PC                          printers
 ┌──────────────────┐   POST /print  ┌──────────────────┐  Windows   ┌──────────────┐
 │ ReceiptService   │ ──────────────▶│  print agent     │──queue───▶│ counter      │
 │  target:counter  │  127.0.0.1:9101│  (scheduled task)│            │ TM-T20III    │
 │  target:kitchen  │                │  html → PDF      │──queue───▶├──────────────┤
 └──────────────────┘                └──────────────────┘            │ kitchen      │
                                                                     │ TM-U220 @ IP │
                                                                     └──────────────┘
```

## Why an agent at all

A browser cannot pick a printer. There is no attribute, CSS rule or flag for it — every
print dialog opens on the OS default printer and a human has to change it. Targeting a
named printer needs a process outside the browser. This agent is that process: it is
roughly 400 lines of Node, runs on the till, and talks to the Windows spooler, which is
the same queue the print dialog was already using — so the 80mm paper size and printer
driver settings you already configured still apply.

Browsers *do* allow an `https://` page to call `http://127.0.0.1` (localhost is exempt from
the mixed-content block), which is why this works from the cloud-hosted app. Chrome sends a
Private Network Access preflight for those calls and the agent answers it.

## Which machine gets the agent

The agent must run on **the computer that both reaches the printers and runs the browser** -
the POS computer itself. The app calls `http://127.0.0.1:9101`, so a developer laptop prints to
its own agent (or to none), never to the shop's printers. Installing it anywhere else has no
effect on the shop's receipts.

## Install, once per till

Elevated PowerShell, one command:

```powershell
.\install.ps1 -CounterPrinter "EPSON TM-T20III" -KitchenPrinter "EPSON TM-U220" -AppOrigin "https://pos.example.com"
```

If this script is not sitting next to `agent.js` (for example you downloaded it from the app), pass
`-AppOrigin` and it fetches the agent from `<AppOrigin>/print-agent/`.

The script:

1. installs Node.js LTS with winget if it is missing,
2. copies the agent to `C:\ProgramData\ChasespotPOS\print-agent`,
3. runs `npm install --omit=dev`,
4. writes `config.json` with both printer names,
5. registers the scheduled task `ChasespotPOS Print Agent` — **at startup, as SYSTEM,
   restart on failure, no time limit, single instance**,
6. starts it and health-checks it.

> Keep `install.ps1` and `uninstall.ps1` pure ASCII. Windows PowerShell reads a BOM-less file
> as ANSI, so an em dash or a smart quote decodes into bytes its tokenizer treats as string
> delimiters and the whole script fails to parse — while looking perfectly fine in the editor.

### Installing on a POS computer, using only the deployed app

Once the app is deployed, the till needs nothing from this repository. `ng build` runs
`prebuild` and publishes the agent to `<app>/print-agent/`, so the installer can fetch its own
files:

| URL | Contents |
| --- | --- |
| `<app>/print-agent/install.ps1` | the installer you run |
| `<app>/print-agent/agent.js` | the agent the installer downloads |
| `<app>/print-agent/package.json` | dependency list for `npm install` |
| `<app>/print-agent/uninstall.ps1` | removal |
| `<app>/print-agent/version.json` | published version |

On the POS computer, in **PowerShell opened as Administrator**:

```powershell
$app = 'https://pos.example.com'          # your deployed app origin, no trailing slash
$src = "$env:TEMP\install-print-agent.ps1"

Invoke-WebRequest "$app/print-agent/install.ps1" -OutFile $src
Unblock-File $src                          # a downloaded script is marked as foreign and will not run
& $src -AppOrigin $app `
       -CounterPrinter 'POSPrinter POS80' `
       -KitchenPrinter 'Xprinter XP-80(Copy 1)'
```

`-AppOrigin` does two jobs: it tells the installer where to download the agent from, and it
becomes `updateUrl`, which is what lets that till update itself later.

Printer names must match `Get-Printer` exactly, including oddities like `(Copy 1)`. If you
leave them off, the installer prints every queue on the machine and you can re-run it.

Two queues for the same printer model are common - `Xprinter XP-80` on one address and
`Xprinter XP-80(Copy 1)` on another - and picking the wrong one prints nothing while looking
correct. If you know the printers' addresses instead of their queue names, let the installer
find the queue, which it reports so you can see what it matched:

```powershell
& $src -AppOrigin $app -CounterPrinterIp 192.168.123.50 -KitchenPrinterIp 192.168.123.100
```

The installer also refuses to stay quiet about a queue that does not exist: if a configured
name is not among `Get-Printer`, it prints every queue with the address each one points at.

Verify, and list the queue names for the next till:

```powershell
Invoke-RestMethod http://127.0.0.1:9101/health
Invoke-RestMethod http://127.0.0.1:9101/printers
Get-ScheduledTask -TaskName 'ChasespotPOS Print Agent' | Format-List State, Principal, Actions
```

To rehearse the download without registering anything, add `-SkipTask -InstallDir C:\Temp\agent-test`.
That needs no admin and leaves the machine untouched:

```powershell
& $src -AppOrigin $app -SkipTask -InstallDir C:\Temp\agent-test
```

### Why you never run `npm run print-agent` again

That was the objection to this approach, and the scheduled task is the answer:

- the task fires at every boot, before anyone logs in,
- the task also **repeats every minute**, so it restarts the agent whether it crashed,
  was killed, or exited cleanly — those last two are why a plain "restart on failure"
  setting is not enough, since an exit code of 0 counts as success,
- running instances are left alone (`MultipleInstances IgnoreNew`), so the repeat is a
  check rather than a duplicate,
- it runs headless under SYSTEM, so no console window and nobody to close it,
- `install.ps1` is the *only* manual step, once per machine.

### Updates without touching the till

`updateUrl` is set to the deployed app origin. Every 30 minutes the agent fetches
`<AppOrigin>/print-agent/agent.js`, compares the embedded `VERSION`, and if it differs it
validates the download with `node --check`, swaps it in and exits. The task's minute repeat
then starts the new version. To ship a new agent, bump `VERSION` in `agent.js`, deploy the
app, and the tills pick it up on their own.

Two guards exist because both failure modes happened on a live till:

- **It validates before swapping** — a truncated download never replaces a working agent.
- **It never exits for a version it already installed** (`agent.js.skip-<version>`). A
  release that cannot start would otherwise be pulled down, swapped in and crashed on
  every check, forever.

An agent that exits to update stays down for up to a minute, which is the trade for never
leaving a till with no agent at all. Earlier versions tried to restart themselves from a
child process; that child lives inside the task's job object and is killed the instant the
agent exits, which is how a till ends up printing everything on one printer while its task
still reports `Ready, last result 0`.

`agent.js` and `package.json` reach `public/print-agent/` through `npm run agent:sync`, which
`ng build` runs automatically.

## Local development

```powershell
cd print-agent
npm install
node agent.js      # reads print-agent/config.json (git-ignored), falls back to defaults
```

Check it:

```powershell
Invoke-RestMethod http://127.0.0.1:9101/health
Invoke-RestMethod http://127.0.0.1:9101/printers      # exact Windows queue names
```

When the agent is not running the app falls back to the chained browser dialogs, so the
POS stays usable on a machine without it.

## HTTP API

| Method | Path       | Purpose                                              |
| ------ | ---------- | ---------------------------------------------------- |
| GET    | `/health`  | version, detected browser, configured printer names   |
| GET    | `/printers`| every Windows print queue name on this PC             |
| GET    | `/config`  | current config, token redacted                        |
| PUT    | `/config`  | update `printers` / `appOrigins`                      |
| POST   | `/print`   | `{ target, documents: [{ title, html }] }`            |

Requests from origins outside `appOrigins` get a 403. Set `token` in the config and the
agent also requires a matching `x-print-token` header — the Angular app sends it from
`environment.printAgentToken`.

## Config

`C:\ProgramData\ChasespotPOS\print-agent\config.json`

```json
{
  "port": 9101,
  "host": "127.0.0.1",
  "token": "",
  "appOrigins": ["https://pos.example.com"],
  "updateUrl": "https://pos.example.com",
  "printers": {
    "counter": { "name": "EPSON TM-T20III", "label": "Counter printer" },
    "kitchen": { "name": "EPSON TM-U220", "label": "Kitchen printer" }
  },
  "page": { "width": "80mm", "margin": "0mm" }
}
```

`name` must match a Windows queue exactly — run `Get-Printer` or hit `/printers` to copy the
name. A network printer with its own IP only needs to be reachable through a queue: if it is
not in Windows yet, add it once with *Add printer → Add manually → TCP/IP port → its IP*.

## Rendering as SYSTEM

The task runs the agent as SYSTEM, and that is the one environment that differs from
running `node agent.js` by hand as a normal user. Chrome and Edge keep their default profile
inside a user's `AppData`, which a service account has no usable equivalent for, so a plain
`launch()` dies with `Failed to launch the browser process!` and every job fails after being
accepted. The agent therefore passes an explicit `userDataDir`
(`<install dir>\browser-profile`) and a service-account-safe argument set. Verified with both
`chrome.exe` and `msedge.exe` rendering an 80mm slip through this path.

If a launch ever fails again, the log names the account, the executable and the profile
directory, which is everything needed to tell a permissions problem from a missing browser.

## Troubleshooting

Start here, on the POS computer itself:

```powershell
$src = "$env:TEMP\diagnose-print.ps1"
Invoke-WebRequest "$app/print-agent/diagnose.ps1" -OutFile $src
Unblock-File $src
& $src -AppOrigin $app                  # add -SendTestTicket to print one kitchen sheet
```

It checks the agent, both queue names, whether the address behind each queue answers (or its
USB device is attached), the origin allowlist and the scheduled task, and every failure prints
the command that fixes it. Read-only unless you pass `-SendTestTicket`.

### When every copy comes out of one printer

That is the browser dialog, not the agent: all three jobs disappear into the default printer.
Any one of these is enough to cause it, and they look identical from the till:

1. **No agent on this computer.** The app calls `http://127.0.0.1:9101`, so an agent installed
   on a developer laptop does nothing for the shop. `diagnose.ps1` fails at check 1.
2. **Origin rejected** — the app is opened at an address that is not in `appOrigins`, so the
   agent answers 403 and the app falls back. The agent log records `rejected origin <url>`.
3. **A configured queue does not exist, or points at a dead address.** The job fails on the
   agent, the app falls back, and the slip lands on the default printer.

The last one is the quietest, because the app cannot tell a refusal from an absence: in both
cases a fallback is the only way to keep the till usable.

- **Nothing prints, log says "No printer configured"** — `printers.<target>.name` is blank or
  misspelled. `Get-Printer` lists the truth.
- **`/health` unreachable from the app** — the agent binds to `127.0.0.1`; if the POS runs on
  another device on the LAN, set `host` to `0.0.0.0` and allow port 9101 through Windows
  Firewall.
- **Slip comes out with a lot of blank paper** — the printer's driver paper size is not 80mm,
  so the measured content height is padded. Check *Printer properties → Preferences → Paper
  size*.
- **Print stops after a Windows update** — Task Scheduler history for
  `ChasespotPOS Print Agent`, plus `C:\ProgramData\ChasespotPOS\print-agent\print-agent.log`.
