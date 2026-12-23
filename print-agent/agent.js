'use strict';

/**
 * Chasespot POS print agent.
 *
 * Runs on the till PC (as a Windows scheduled task at startup) and gives the
 * browser a way to print to a *named* printer, which browsers cannot do.
 *
 *   POST /print { target: "counter" | "kitchen", documents: [{ title, html }] }
 *
 * Each document is rendered to a PDF with the locally installed Chrome/Edge and
 * spooled to the printer configured for that target through the Windows queue.
 * Because it goes through the Windows queue, 80mm paper size and driver settings
 * keep applying exactly as they did with the browser dialog.
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const VERSION = '1.2.2';
const TASK_NAME = 'ChasespotPOS Print Agent';
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const DEFAULT_CONFIG = {
  port: 9101,
  host: '127.0.0.1',
  token: '',
  appOrigins: ['http://localhost:4200', 'http://127.0.0.1:4200'],
  updateUrl: '',
  updateIntervalMinutes: 30,
  renderTimeoutMs: 30000,
  printers: {
    counter: { name: '', label: 'Counter printer' },
    kitchen: { name: '', label: 'Kitchen printer' },
  },
  page: { width: '80mm', margin: '0mm' },
};

// ── Config ──────────────────────────────────────────────────────────────

function installDir() {
  const root = process.env.PROGRAMDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(root, 'ChasespotPOS', 'print-agent');
}

function configPath() {
  if (process.env.PRINT_AGENT_CONFIG) return path.resolve(process.env.PRINT_AGENT_CONFIG);
  const installed = path.join(installDir(), 'config.json');
  if (fs.existsSync(installed)) return installed;
  return path.join(__dirname, 'config.json');
}

function loadConfig() {
  const file = configPath();
  let stored = {};
  try {
    // Strip the BOM: PowerShell's Set-Content and Notepad both add one, and JSON.parse
    // refuses it — that would silently drop both printer names.
    stored = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code !== 'ENOENT') log(`config unreadable at ${file}: ${err.message}`);
  }
  const merged = { ...DEFAULT_CONFIG, ...stored };
  merged.printers = { ...DEFAULT_CONFIG.printers, ...(stored.printers || {}) };
  merged.page = { ...DEFAULT_CONFIG.page, ...(stored.page || {}) };
  return merged;
}

function saveConfig(config) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

// ── Logging ─────────────────────────────────────────────────────────────

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  try {
    const file = path.join(path.dirname(configPath()), 'print-agent.log');
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    /* logging must never break printing */
  }
}

// ── Dependencies (lazy so /health works before npm install) ─────────────

function requireDep(name) {
  try {
    return require(name);
  } catch {
    throw new Error(`Missing dependency "${name}" — run "npm install --omit=dev" in ${__dirname}`);
  }
}

/** The account the agent runs as. Under the scheduled task this is SYSTEM, which changes
 *  what the browser needs (see the launch options below). */
function accountName() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME || 'unknown account';
  }
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);

  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

// ── Printing ────────────────────────────────────────────────────────────

let queue = Promise.resolve();

/** Serialises jobs so two receipts never interleave on the same printer. */
function enqueue(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

async function renderDocument(browser, html, config) {
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'load', timeout: config.renderTimeoutMs });
    // Measure the slip itself. documentElement.scrollHeight is clamped to the viewport, so a
    // short ticket would get a full-page-tall PDF and feed a hand's width of blank paper.
    const height = await page.evaluate(() => {
      const slip = document.body.firstElementChild ?? document.body;
      return Math.ceil(slip.getBoundingClientRect().height);
    });
    const file = path.join(
      os.tmpdir(),
      `pos-print-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`,
    );
    await page.pdf({
      path: file,
      width: config.page.width,
      // Height is measured from the content so the printer never ejects a blank slip.
      height: `${Math.max(height, 1)}px`,
      margin: { top: config.page.margin, right: 0, bottom: 0, left: 0 },
      printBackground: true,
    });
    return file;
  } finally {
    await page.close();
  }
}

async function spool(file, printerName) {
  const { print } = requireDep('pdf-to-printer');
  await print(file, { printer: printerName });
}

async function printJob(target, documents, config) {
  const printer = config.printers[target];
  if (!printer || !printer.name) {
    const error = new Error(`No printer configured for "${target}" — set it in the agent config.`);
    error.status = 400;
    throw error;
  }

  const puppeteer = requireDep('puppeteer-core');
  const executablePath = findBrowser();
  if (!executablePath) {
    const error = new Error('No Chrome or Edge found on this PC — set CHROME_PATH.');
    error.status = 503;
    throw error;
  }

  const profileDir = path.join(installDir(), 'browser-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      // The agent runs as SYSTEM under a scheduled task. There, Chrome and Edge have no
      // usable default profile (their usual location lives under a user's AppData), and the
      // launch dies with "Failed to launch the browser process!". An explicit writable
      // profile is what makes headless rendering work under a service account.
      userDataDir: profileDir,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        // Edge and Chrome refuse to render PDFs for a service account with code integrity
        // enforced on the renderer, which surfaces as the same opaque launch failure.
        '--disable-features=RendererCodeIntegrity,Translate,MediaRouter',
      ],
    });
  } catch (err) {
    log(`could not start ${path.basename(executablePath)} as ${accountName()}: ${err.message}`);
    log(`  executable: ${executablePath}`);
    log(`  profile:    ${profileDir}`);
    const error = new Error(
      `could not start ${path.basename(executablePath)} to render the ${target} job: ${err.message}. ` +
        `Profile ${profileDir} must be writable by ${accountName()}.`,
    );
    error.status = 503;
    throw error;
  }

  try {
    for (const document of documents) {
      const file = await renderDocument(browser, document.html, config);
      try {
        await spool(file, printer.name);
        log(`printed "${document.title || 'document'}" to ${printer.name}`);
      } finally {
        fs.promises.unlink(file).catch(() => undefined);
      }
    }
  } finally {
    await browser.close();
  }

  return { printer: printer.name, printed: documents.length };
}

// ── Self update ─────────────────────────────────────────────────────────

let updating = false;

async function checkForUpdate(config) {
  if (updating || !config.updateUrl) return;
  updating = true;
  try {
    const base = config.updateUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/print-agent/agent.js`, { cache: 'no-store' });
    if (!res.ok) return;
    const remote = await res.text();
    const match = remote.match(/const VERSION = '([^']+)'/);
    if (!match || match[1] === VERSION) return;

    const next = match[1];
    const target = path.join(__dirname, 'agent.js');
    const staged = `${target}.candidate.js`;

    // A version that has already been swapped in once is never retried: if it fails to
    // start, retrying it on every check would leave the till in a crash loop.
    if (fs.existsSync(`${target}.skip-${next}`)) return;

    // A truncated or corrupt download must never replace a working agent, because the task
    // would then restart into a file that cannot run. This checks the source text itself:
    // an earlier version shelled out to `node --check <staged file>`, which refuses any
    // extension other than .js/.cjs/.mjs before reading a single byte, so every good update
    // was "rejected" as unparseable when the staging file was named agent.js.next.
    try {
      new vm.Script(remote, { filename: 'agent.candidate.js' });
    } catch (err) {
      log(`update ${VERSION} -> ${next} rejected, downloaded file does not parse: ${err.message.split('\n')[0]}`);
      return;
    }

    fs.writeFileSync(staged, remote, 'utf8');
    fs.renameSync(staged, target);
    fs.writeFileSync(`${target}.skip-${next}`, new Date().toISOString(), 'utf8');
    log(`updated agent ${VERSION} -> ${next}, exiting so the scheduled task restarts it`);

    // Deliberately does NOT try to restart itself. The old code spawned a helper that
    // ran `schtasks /end` then `schtasks /run`, but that helper lives inside the task's
    // job object and is killed the moment this process exits, so the agent stayed down
    // until someone noticed. The task repeats every minute instead (see install.ps1),
    // which recovers from a clean exit, a crash or a kill alike.
    updating = false;
    process.exit(0);
  } catch (err) {
    log(`update check failed: ${err.message}`);
  } finally {
    updating = false;
  }
}

// ── HTTP ────────────────────────────────────────────────────────────────

function corsHeaders(origin, config) {
  if (!origin) return {};
  const allowed = config.appOrigins.includes('*') || config.appOrigins.includes(origin);
  if (!allowed) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
    'Access-Control-Allow-Headers': 'content-type,x-print-token',
    // Chrome asks for this when an https page calls a localhost service.
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function send(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function handle(req, res, config) {
  const origin = req.headers.origin;
  const cors = corsHeaders(origin, config);
  if (cors === null) {
    log(`rejected origin ${origin}`);
    return send(res, 403, { ok: false, error: 'Origin not allowed' });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    return res.end();
  }

  if (config.token && req.headers['x-print-token'] !== config.token) {
    return send(res, 401, { ok: false, error: 'Bad or missing print token' }, cors);
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(
      res,
      200,
      {
        ok: true,
        version: VERSION,
        platform: process.platform,
        browser: findBrowser(),
        printers: {
          counter: config.printers.counter.name || null,
          kitchen: config.printers.kitchen.name || null,
        },
      },
      cors,
    );
  }

  if (req.method === 'GET' && url.pathname === '/printers') {
    try {
      const { getPrinters } = requireDep('pdf-to-printer');
      const printers = await getPrinters();
      return send(
        res,
        200,
        { ok: true, printers: printers.map((p) => p.name) },
        cors,
      );
    } catch (err) {
      return send(res, 500, { ok: false, error: err.message }, cors);
    }
  }

  if (req.method === 'GET' && url.pathname === '/config') {
    const { token, ...safe } = config;
    return send(res, 200, { ok: true, config: safe }, cors);
  }

  if (req.method === 'PUT' && url.pathname === '/config') {
    const body = await readBody(req);
    if (body.printers) {
      for (const target of ['counter', 'kitchen']) {
        if (body.printers[target])
          config.printers[target] = { ...config.printers[target], ...body.printers[target] };
      }
    }
    if (Array.isArray(body.appOrigins)) config.appOrigins = body.appOrigins;
    saveConfig(config);
    log('config updated');
    return send(res, 200, { ok: true }, cors);
  }

  if (req.method === 'POST' && url.pathname === '/print') {
    const body = await readBody(req);
    const target = body.target;
    const documents = Array.isArray(body.documents) ? body.documents : [];
    if (target !== 'counter' && target !== 'kitchen') {
      return send(res, 400, { ok: false, error: 'target must be "counter" or "kitchen"' }, cors);
    }
    if (!documents.length || documents.some((doc) => typeof doc?.html !== 'string')) {
      return send(res, 400, { ok: false, error: 'documents must be [{ title, html }]' }, cors);
    }

    // Logged before printing so the log can answer "did the till call us at all?" even when
    // the job then fails. A successful /health probe is deliberately silent.
    log(`print request (${target}) from ${origin ?? 'no-origin'}: ${documents.length} document(s)`);

    try {
      const result = await enqueue(() => printJob(target, documents, config));
      return send(res, 200, { ok: true, ...result }, cors);
    } catch (err) {
      log(`print failed (${target}): ${err.message}`);
      return send(res, err.status || 500, { ok: false, error: err.message }, cors);
    }
  }

  return send(res, 404, { ok: false, error: 'Not found' }, cors);
}

// ── Boot ────────────────────────────────────────────────────────────────

function start() {
  const config = loadConfig();
  const server = http.createServer((req, res) => {
    handle(req, res, config).catch((err) => {
      send(res, 500, { ok: false, error: err.message }, corsHeaders(req.headers.origin, config) || {});
    });
  });

  server.on('error', (err) => {
    log(`server error: ${err.message}`);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    log(`print agent v${VERSION} listening on http://${config.host}:${config.port}`);
    // Both of these decide whether a job can be rendered, and neither is obvious from the
    // app side, so they belong in the log next to the version.
    log(`counter="${config.printers.counter.name}" kitchen="${config.printers.kitchen.name}"`);
    log(`account=${accountName()} browser=${findBrowser() || '(none found)'}`);
  });

  if (config.updateUrl) {
    setTimeout(() => checkForUpdate(config), 30_000);
    setInterval(() => checkForUpdate(config), config.updateIntervalMinutes * 60_000);
  }
}

if (require.main === module) start();

module.exports = { start, VERSION };
