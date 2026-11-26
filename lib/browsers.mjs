// Browser profiles: which real, installed browser build the Playwright MCP server launches for a job,
// and the settings (locale, timezone, screen, persistent cookies) that make it look like one ordinary user.
//
// The rule: never claim to be a browser we are not running. The user agent is derived from the binary's
// real version, so it agrees with the Client Hints, JS features and TLS fingerprint the engine produces.
// The only rewrite is removing "Headless" from Chromium's UA.
//
// Store: <browsersDir>/browsers.json  { rev, defaultId, profiles: [...] }
// Persistent profiles keep cookies in <browsersDir>/<id>/profile/.
import { readdirSync, existsSync, statSync, mkdirSync, rmSync, accessSync, constants } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { join, basename, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { readJson, writeJsonAtomic } from './config.mjs';
import { httpError } from './files.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
export const ENGINES = ['chromium', 'firefox'];

// Locale + timezone pairs. Pick the one that matches the server's IP: sites compare them.
export const LOCATIONS = [
  { id: 'fi-en', label: 'Finland, English UI', locale: 'en-US', timezoneId: 'Europe/Helsinki' },
  { id: 'fi-fi', label: 'Finland, Finnish UI', locale: 'fi-FI', timezoneId: 'Europe/Helsinki' },
  { id: 'se', label: 'Sweden', locale: 'sv-SE', timezoneId: 'Europe/Stockholm' },
  { id: 'de', label: 'Germany', locale: 'de-DE', timezoneId: 'Europe/Berlin' },
  { id: 'nl', label: 'Netherlands', locale: 'nl-NL', timezoneId: 'Europe/Amsterdam' },
  { id: 'uk', label: 'United Kingdom', locale: 'en-GB', timezoneId: 'Europe/London' },
  { id: 'us-east', label: 'USA, East', locale: 'en-US', timezoneId: 'America/New_York' },
  { id: 'us-west', label: 'USA, West', locale: 'en-US', timezoneId: 'America/Los_Angeles' },
  { id: 'vn', label: 'Vietnam', locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh', aliases: ['Asia/Saigon'] },
];

// Common desktop screens. The viewport is the screen minus taskbar, tabs and address bar.
export const SCREENS = [
  { width: 1920, height: 1080, viewport: { width: 1920, height: 945 }, deviceScaleFactor: 1 },
  { width: 1536, height: 864, viewport: { width: 1536, height: 730 }, deviceScaleFactor: 1.25 },
  { width: 1366, height: 768, viewport: { width: 1366, height: 633 }, deviceScaleFactor: 1 },
  { width: 1440, height: 900, viewport: { width: 1440, height: 765 }, deviceScaleFactor: 1 },
  { width: 2560, height: 1440, viewport: { width: 2560, height: 1305 }, deviceScaleFactor: 1 },
];

// Playwright MCP flags that the per-run --config replaces.
const VALUE_FLAGS = new Set(['--browser', '--user-agent', '--user-data-dir', '--executable-path', '--viewport-size', '--device', '--config', '--storage-state']);
const BOOL_FLAGS = new Set(['--headless', '--isolated']);

export const hostTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// Same zone under any alias (Asia/Saigon = Asia/Ho_Chi_Minh, Europe/Kiev = Europe/Kyiv).
export function sameTimezone(a, b) {
  if (!a || !b) return false;
  try {
    const canon = (tz) => new Intl.DateTimeFormat('en', { timeZone: tz }).resolvedOptions().timeZone;
    return a === b || canon(a) === canon(b);
  } catch {
    return false;
  }
}

// ── store ──────────────────────────────────────────────────────────────────

const storeFile = (cfg) => join(cfg.browsersDir, 'browsers.json');

export function readBrowsers(cfg) {
  const s = readJson(storeFile(cfg), null);
  return {
    rev: Number.isInteger(s?.rev) ? s.rev : 0,
    defaultId: s?.defaultId ?? null,
    profiles: Array.isArray(s?.profiles) ? s.profiles : [],
  };
}

// fn mutates a copy of the store. expectRev (from the page) refuses edits made on stale data.
export function changeBrowsers(cfg, expectRev, fn) {
  const cur = readBrowsers(cfg);
  if (expectRev != null && expectRev !== cur.rev) {
    throw httpError(409, 'Browser profiles were changed somewhere else. Reload the page and try again.');
  }
  const next = structuredClone(cur);
  fn(next);
  if (next.defaultId && !next.profiles.some((p) => p.id === next.defaultId)) next.defaultId = null;
  next.rev = cur.rev + 1;
  writeJsonAtomic(storeFile(cfg), next);
  return next;
}

export function saveProfile(cfg, expectRev, input) {
  let saved;
  const store = changeBrowsers(cfg, expectRev, (s) => {
    const existing = input.id ? s.profiles.find((p) => p.id === input.id) : null;
    if (input.id && !existing) throw httpError(404, 'browser profile not found');
    const id = existing ? existing.id : uniqueId(s.profiles, input.label);
    saved = normalizeProfile({ ...input, id }, existing);
    if (existing) s.profiles[s.profiles.indexOf(existing)] = saved;
    else s.profiles.push(saved);
    if (!s.defaultId && saved.enabled) s.defaultId = saved.id; // the first profile becomes the default
  });
  return { store, profile: saved };
}

export function deleteProfile(cfg, expectRev, id, removeData = false) {
  const store = changeBrowsers(cfg, expectRev, (s) => {
    const i = s.profiles.findIndex((p) => p.id === id);
    if (i < 0) throw httpError(404, 'browser profile not found');
    s.profiles.splice(i, 1);
  });
  if (removeData && ID_RE.test(id)) rmSync(join(cfg.browsersDir, id), { recursive: true, force: true });
  return store;
}

export function setDefaultProfile(cfg, expectRev, id) {
  return changeBrowsers(cfg, expectRev, (s) => {
    if (id != null && !s.profiles.some((p) => p.id === id && p.enabled)) throw httpError(404, 'no enabled profile with that id');
    s.defaultId = id ?? null;
  });
}

function uniqueId(profiles, label) {
  const base = String(label || 'browser').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26) || 'browser';
  const seed = base.length < 2 ? `${base}-b` : base;
  let id = seed;
  for (let n = 2; profiles.some((p) => p.id === id); n++) id = `${seed}-${n}`;
  return id;
}

const int = (v, min, max, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `${name} must be a whole number from ${min} to ${max}`);
  return n;
};

export function normalizeProfile(input, existing = null) {
  const id = String(input.id ?? '');
  if (!ID_RE.test(id)) throw httpError(400, 'invalid profile id');
  const label = String(input.label ?? '').trim();
  if (!label || label.length > 60) throw httpError(400, 'label must be 1-60 characters');
  const engine = String(input.engine ?? '');
  if (!ENGINES.includes(engine)) throw httpError(400, `engine must be one of: ${ENGINES.join(', ')}`);

  const executablePath = String(input.executablePath ?? '').trim();
  if (!isAbsolute(executablePath)) throw httpError(400, 'choose an installed browser (an absolute executable path)');
  if (!isExecutable(executablePath)) throw httpError(400, `no executable browser at ${executablePath}`);
  const info = browserInfo(executablePath);

  let userAgent = String(input.userAgent ?? 'auto').trim() || 'auto';
  if (userAgent !== 'auto' && (userAgent.length < 20 || userAgent.length > 400 || /[\x00-\x1f\x7f]/.test(userAgent))) {
    throw httpError(400, 'custom user agent must be 20-400 characters on one line');
  }

  let locale;
  try {
    [locale] = Intl.getCanonicalLocales(String(input.locale ?? ''));
  } catch {}
  if (!locale) throw httpError(400, 'locale must be a language tag such as en-US or fi-FI');
  const timezoneId = String(input.timezoneId ?? '');
  if (!validTimezone(timezoneId)) throw httpError(400, 'timezone must be an IANA name such as Europe/Helsinki');

  const screen = { width: int(input.screen?.width, 320, 7680, 'screen width'), height: int(input.screen?.height, 320, 4320, 'screen height') };
  const viewport = { width: int(input.viewport?.width, 320, screen.width, 'viewport width'), height: int(input.viewport?.height, 240, screen.height, 'viewport height') };
  const dsf = Number(input.deviceScaleFactor ?? 1);
  if (!(dsf >= 1 && dsf <= 4)) throw httpError(400, 'device scale factor must be from 1 to 4');

  return {
    id, label, engine, executablePath,
    product: info?.product ?? existing?.product ?? null,
    version: info?.version ?? existing?.version ?? null,
    userAgent, locale, timezoneId, screen, viewport, deviceScaleFactor: dsf,
    headless: input.headless !== false,
    persistent: input.persistent !== false,
    hideWebdriver: input.hideWebdriver !== false,
    enabled: input.enabled !== false,
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastTest: existing?.lastTest ?? null,
  };
}

export function validTimezone(tz) {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ── detect installed browsers ──────────────────────────────────────────────

function isExecutable(p) {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const versionCache = new Map(); // path -> { mtimeMs, info }

// { product: "Chromium", version: "131.0.6778.85", major: 131 } from `<binary> --version`, or null.
export function browserInfo(path) {
  let mtimeMs;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  const hit = versionCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) return hit.info;
  let info = null;
  try {
    const out = execFileSync(path, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    info = parseVersion(out);
  } catch {}
  versionCache.set(path, { mtimeMs, info });
  return info;
}

export function parseVersion(out) {
  const line = String(out).trim().split('\n').pop();
  const m = line.match(/^(.*?)\s*(\d+)\.(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  const version = [m[2], m[3], m[4], m[5]].filter((x) => x != null).join('.');
  const product = m[1].replace(/^Mozilla\s+/, '').trim() || 'Browser';
  return { product, version, major: Number(m[2]) };
}

export const playwrightCacheDir = () => process.env.PLAYWRIGHT_BROWSERS_PATH
  || (process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches', 'ms-playwright') : join(homedir(), '.cache', 'ms-playwright'));

// Executables that count as a browser a real person runs. Headless shells are left out on purpose.
const EXEC_NAMES = new Set(['chrome', 'Chromium', 'Google Chrome for Testing', 'firefox']);

function findExecutables(dir, depth) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory() && depth > 0) out.push(...findExecutables(p, depth - 1));
    else if (EXEC_NAMES.has(e.name) && isExecutable(p)) out.push(p);
  }
  return out;
}

const SYSTEM_PATHS = {
  linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/microsoft-edge'],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
};

let detectCache = null;

// Browsers installed on this machine that Playwright can drive.
// Firefox only from Playwright's cache: Playwright cannot control a stock Firefox.
export function detectBrowsers({ fresh = false } = {}) {
  if (!fresh && detectCache && Date.now() - detectCache.at < 60_000) return detectCache.list;
  const list = [];
  const cache = playwrightCacheDir();
  let dirs = [];
  try {
    dirs = readdirSync(cache).filter((d) => /^(chromium|firefox)-\d+$/.test(d)).sort();
  } catch {}
  for (const d of dirs) {
    const engine = d.startsWith('firefox') ? 'firefox' : 'chromium';
    for (const path of findExecutables(join(cache, d), 4)) {
      if (engine === 'chromium' && basename(path) === 'firefox') continue;
      const info = browserInfo(path);
      if (info) list.push({ engine, source: 'playwright', build: d, path, ...info });
    }
  }
  for (const path of SYSTEM_PATHS[process.platform] || []) {
    if (!isExecutable(path)) continue;
    const info = browserInfo(path);
    if (info) list.push({ engine: 'chromium', source: 'system', build: null, path, ...info });
  }
  list.sort((a, b) => a.engine.localeCompare(b.engine) || b.major - a.major || a.source.localeCompare(b.source));
  detectCache = { at: Date.now(), list };
  return list;
}

// ── user agent + consistency ───────────────────────────────────────────────

const UA_OS = {
  darwin: 'Macintosh; Intel Mac OS X 10_15_7', // frozen value Chrome reports on every macOS
  win32: 'Windows NT 10.0; Win64; x64',
  linux: 'X11; Linux x86_64', // Chrome's reduced UA says x86_64 on every Linux, including arm64
};

// The UA a normal, headed copy of this exact browser sends on this OS. null = do not override.
export function resolveUserAgent(profile, info = { major: Number.parseInt(profile.version, 10), product: profile.product }, platform = process.platform) {
  if (profile.userAgent && profile.userAgent !== 'auto') return profile.userAgent;
  if (profile.engine !== 'chromium') return null; // Firefox headless sends its normal UA
  const major = info?.major;
  if (!Number.isInteger(major)) return null;
  const os = UA_OS[platform] || UA_OS.linux;
  const edge = /edge/i.test(info.product || '') ? ` Edg/${major}.0.0.0` : '';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36${edge}`;
}

// [{ level: 'warn'|'info', text }] about settings that disagree with each other or with the machine.
export function checkProfile(profile, { info = undefined, platform = process.platform, timezone = hostTimezone(), env = process.env } = {}) {
  const out = [];
  const warn = (text) => out.push({ level: 'warn', text });
  const note = (text) => out.push({ level: 'info', text });
  const real = info === undefined ? browserInfo(profile.executablePath) : info;

  if (!real) warn(`Browser not found or not runnable at ${profile.executablePath}. Jobs fall back to the Playwright default.`);
  else if (profile.version && real.version !== profile.version) note(`Browser was updated: ${profile.version} → ${real.version}. The user agent follows automatically.`);

  if (profile.engine === 'firefox' && !String(profile.executablePath).startsWith(playwrightCacheDir())) {
    warn('Playwright can only drive its own Firefox build (npx playwright install firefox), not a stock Firefox.');
  } else if (profile.engine === 'firefox') {
    note('Firefox only works with the Playwright version that installed it. If Test fails with a protocol error, pin @playwright/mcp to that version in mcpConfig or reinstall Firefox with it.');
  }

  const ua = profile.userAgent && profile.userAgent !== 'auto' ? profile.userAgent : null;
  if (ua) {
    if (/headless/i.test(ua)) warn('The user agent says "Headless". That is the most common bot signal.');
    const osClaim = /Windows NT/.test(ua) ? 'win32' : /Macintosh|Mac OS X/.test(ua) ? 'darwin' : /Linux|X11/.test(ua) ? 'linux' : null;
    if (osClaim && osClaim !== platform && !(osClaim === 'linux' && platform === 'linux')) {
      warn(`The user agent claims ${({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' })[osClaim]}, but the browser runs on ${({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' })[platform] || platform}. navigator.platform, fonts and Client Hints will disagree.`);
    }
    const chrome = ua.match(/Chrome\/(\d+)/);
    const firefox = ua.match(/Firefox\/(\d+)/);
    if (profile.engine === 'chromium' && firefox && !chrome) warn('The user agent claims Firefox, but the engine is Chromium.');
    if (profile.engine === 'firefox' && chrome) warn('The user agent claims Chrome, but the engine is Firefox.');
    const claimed = Number((chrome || firefox)?.[1]);
    if (real && claimed && claimed !== real.major) warn(`The user agent claims version ${claimed}, but the installed browser is ${real.major}. The sec-ch-ua header will still say ${real.major}.`);
  }

  if (!validTimezone(profile.timezoneId || '')) warn('Unknown timezone.');
  else if (timezone && !sameTimezone(profile.timezoneId, timezone)) note(`Timezone differs from the server's (${timezone}). Sites compare it with the location of your IP address.`);

  if (profile.viewport && profile.screen && (profile.viewport.width > profile.screen.width || profile.viewport.height > profile.screen.height)) {
    warn('The viewport is larger than the screen.');
  }
  if (profile.headless === false && platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    warn('Headed mode needs a display. This server has none, so the browser will not start (use headless or xvfb-run).');
  }
  if (profile.persistent === false) note('Fresh profile every run: no cookies or history are kept, which looks like a new visitor each time.');
  return out;
}

// ── Playwright MCP config ──────────────────────────────────────────────────

export const profileDataDir = (cfg, id) => join(cfg.browsersDir, id, 'profile');

// The file passed to `@playwright/mcp --config`.
export function buildPlaywrightConfig(cfg, profile, { isolated = false, info = undefined } = {}) {
  const real = info === undefined ? browserInfo(profile.executablePath) : info;
  const userAgent = resolveUserAgent(profile, real || undefined);
  const chromium = profile.engine === 'chromium';
  const persistent = profile.persistent !== false && !isolated;
  const launchOptions = {
    headless: profile.headless !== false,
    ...(real ? { executablePath: profile.executablePath } : {}),
  };
  if (profile.hideWebdriver !== false) {
    if (chromium) {
      launchOptions.args = ['--disable-blink-features=AutomationControlled'];
      launchOptions.ignoreDefaultArgs = ['--enable-automation'];
    } else {
      launchOptions.firefoxUserPrefs = { 'dom.webdriver.enabled': false };
    }
  }
  const contextOptions = {
    locale: profile.locale,
    timezoneId: profile.timezoneId,
    viewport: profile.viewport,
    screen: profile.screen,
    deviceScaleFactor: profile.deviceScaleFactor ?? 1,
    ...(userAgent ? { userAgent } : {}),
  };
  return {
    browser: {
      browserName: profile.engine,
      isolated: !persistent,
      ...(persistent ? { userDataDir: profileDataDir(cfg, profile.id) } : {}),
      launchOptions,
      contextOptions,
    },
  };
}

// Name of the Playwright server in an MCP config ({ mcpServers: {...} }), or null.
export function findPlaywrightServer(mcp, preferred = null) {
  const servers = mcp?.mcpServers;
  if (!servers || typeof servers !== 'object') return null;
  if (preferred && servers[preferred]) return preferred;
  const byPackage = Object.keys(servers).find((k) => [servers[k]?.command, ...(servers[k]?.args || [])].some((a) => /@playwright\/mcp/.test(String(a))));
  return byPackage || (servers.playwright ? 'playwright' : null);
}

// Copy of the MCP config whose Playwright server reads its browser settings from configPath.
export function deriveMcpConfig(mcp, serverName, configPath) {
  const copy = structuredClone(mcp);
  const server = copy.mcpServers[serverName];
  const args = Array.isArray(server.args) ? server.args.map(String) : [];
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].split('=')[0];
    if (BOOL_FLAGS.has(flag)) continue;
    if (VALUE_FLAGS.has(flag)) {
      if (!args[i].includes('=')) i++; // skip its value too
      continue;
    }
    kept.push(args[i]);
  }
  server.args = [...kept, '--config', configPath];
  return copy;
}

function playwrightServer(cfg) {
  if (!cfg.mcpConfig) return { error: 'no mcpConfig is set in config.json' };
  const mcp = readJson(cfg.mcpConfig, null);
  if (!mcp) return { error: `cannot read mcpConfig ${cfg.mcpConfig}` };
  const name = findPlaywrightServer(mcp, cfg.browsers?.mcpServer);
  if (!name) return { error: `no Playwright MCP server in ${basename(cfg.mcpConfig)}` };
  if (!mcp.mcpServers[name].command) return { error: `MCP server "${name}" is not a local command, so its browser cannot be configured` };
  return { mcp, name };
}

export function mcpStatus(cfg) {
  const s = playwrightServer(cfg);
  return s.error ? { ok: false, error: s.error } : { ok: true, server: s.name };
}

const publicProfile = (p, version) => ({ id: p.id, label: p.label, product: p.product, version: version ?? p.version });

// Run setup: write runs/<id>/playwright.json + mcp.json for the chosen (or default) profile.
// Returns { mcpPath, browser, notes }; without mcpPath the job uses cfg.mcpConfig unchanged.
export function prepareRunBrowser(cfg, requestedId, dir) {
  const store = readBrowsers(cfg);
  const notes = [];
  let profile = null;
  if (requestedId) {
    profile = store.profiles.find((p) => p.id === requestedId && p.enabled) || null;
    if (!profile) notes.push(`Browser profile "${requestedId}" is missing or disabled; using the default.`);
  }
  profile ||= store.profiles.find((p) => p.id === store.defaultId && p.enabled) || null;
  if (!profile) return { notes };

  const server = playwrightServer(cfg);
  if (server.error) return { notes: [...notes, `Browser profile "${profile.label}" not applied: ${server.error}.`] };
  const info = browserInfo(profile.executablePath);
  if (!info) return { notes: [...notes, `Browser profile "${profile.label}" not applied: no runnable browser at ${profile.executablePath}. Using the Playwright default.`] };

  const pwPath = join(dir, 'playwright.json');
  const pw = buildPlaywrightConfig(cfg, profile, { info });
  if (pw.browser.userDataDir) mkdirSync(pw.browser.userDataDir, { recursive: true });
  writeJsonAtomic(pwPath, pw);
  const mcpPath = join(dir, 'mcp.json');
  writeJsonAtomic(mcpPath, deriveMcpConfig(server.mcp, server.name, pwPath));
  return { mcpPath, browser: { ...publicProfile(profile, info.version), userAgent: pw.browser.contextOptions.userAgent ?? null }, notes };
}

// ── live test ──────────────────────────────────────────────────────────────

const TEST_TIMEOUT = 90_000;
let testRunning = false;

const PATH_EXTRA = (home) => [`${home}/.local/bin`, `${home}/.npm-global/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];

// Start the Playwright MCP server with this profile (isolated: no cookies touched), open a local page,
// and report what a website sees: request headers and the navigator / screen / timezone values.
export async function testProfile(cfg, profile) {
  if (testRunning) throw httpError(409, 'A browser test is already running.');
  const server = playwrightServer(cfg);
  if (server.error) throw httpError(400, `Cannot test: ${server.error}.`);
  testRunning = true;
  const dir = join(cfg.browsersDir, profile.id);
  mkdirSync(dir, { recursive: true });
  const pwPath = join(dir, 'test-playwright.json');
  writeJsonAtomic(pwPath, buildPlaywrightConfig(cfg, profile, { isolated: true }));
  const mcp = deriveMcpConfig(server.mcp, server.name, pwPath).mcpServers[server.name];

  let echo, child;
  try {
    const { url, report } = await startEchoServer();
    echo = url.server;
    const home = process.env.HOME || homedir();
    child = spawn(mcp.command, mcp.args, {
      cwd: dir, // the MCP server writes page snapshots to .playwright-mcp/ in its working folder
      env: { ...process.env, ...(mcp.env || {}), PATH: [process.env.PATH, ...PATH_EXTRA(home)].filter(Boolean).join(':') },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const rpc = jsonRpc(child);
    const deadline = new Promise((_, reject) => setTimeout(() => reject(new Error(`no result after ${TEST_TIMEOUT / 1000}s${rpc.stderrTail() ? `: ${rpc.stderrTail()}` : ''}`)), TEST_TIMEOUT).unref());
    const flow = (async () => {
      await rpc.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-runner-ui-browser-test', version: '1' } });
      rpc.notify('notifications/initialized');
      const nav = await rpc.call('tools/call', { name: 'browser_navigate', arguments: { url: url.href } });
      if (nav?.isError) throw new Error(nav.content?.map((c) => c.text).join('\n').slice(0, 600) || 'navigation failed');
      const got = await Promise.race([report, new Promise((r) => setTimeout(() => r(null), 15_000))]);
      rpc.call('tools/call', { name: 'browser_close', arguments: {} }).catch(() => {});
      if (!got) throw new Error('the page loaded but its script did not report back');
      return got;
    })();
    const seen = await Promise.race([flow, deadline, rpc.exited]);
    return { at: new Date().toISOString(), ...analyzeTest(profile, seen) };
  } finally {
    testRunning = false;
    echo?.close();
    if (child?.pid) {
      setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, 1500).unref();
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 8000).unref();
    }
    rmSync(pwPath, { force: true });
  }
}

function jsonRpc(child) {
  let buf = '';
  let nextId = 1;
  let stderr = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'MCP error'));
      else p.resolve(msg.result);
    }
  });
  child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-2000); });
  const send = (obj) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  const stderrTail = () => stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400);
  const exited = new Promise((_, reject) => {
    child.on('error', (err) => reject(new Error(`could not start the MCP server: ${err.message}`)));
    child.on('exit', (code) => reject(new Error(`the MCP server exited (code ${code})${stderrTail() ? `: ${stderrTail()}` : ''}`)));
  });
  exited.catch(() => {});
  return {
    exited,
    stderrTail,
    notify: (method, params) => send({ method, ...(params ? { params } : {}) }),
    call: (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    }),
  };
}

const PROBE = `(async () => {
  const n = navigator;
  const out = {
    userAgent: n.userAgent, webdriver: n.webdriver, languages: n.languages, language: n.language,
    platform: n.platform, hardwareConcurrency: n.hardwareConcurrency, deviceMemory: n.deviceMemory ?? null,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screen: { width: screen.width, height: screen.height }, viewport: { width: innerWidth, height: innerHeight },
    devicePixelRatio: devicePixelRatio, pdfViewerEnabled: n.pdfViewerEnabled ?? null, plugins: n.plugins?.length ?? null,
    uaData: null,
  };
  try {
    if (n.userAgentData) {
      out.uaData = { brands: n.userAgentData.brands, mobile: n.userAgentData.mobile, platform: n.userAgentData.platform };
      Object.assign(out.uaData, await n.userAgentData.getHighEntropyValues(['architecture', 'platformVersion', 'fullVersionList']));
    }
  } catch {}
  out.headers = window.__HEADERS__;
  await fetch('/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(out) });
  document.body.textContent = 'reported';
})();`;

// Local page on 127.0.0.1 that echoes the navigation's request headers and posts the probe back.
function startEchoServer() {
  return new Promise((resolveStart, rejectStart) => {
    let gotReport;
    const report = new Promise((r) => { gotReport = r; });
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/report') {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
        req.on('end', () => {
          res.end('ok');
          try { gotReport(JSON.parse(body)); } catch {}
        });
        return;
      }
      if (req.url !== '/') { res.writeHead(404).end(); return; }
      const headers = JSON.stringify(rawHeaders(req)).replace(/</g, '\\u003c');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>browser test</title><body>testing…<script>window.__HEADERS__=${headers};${PROBE}</script>`);
    });
    server.on('error', rejectStart);
    server.listen(0, '127.0.0.1', () => {
      const href = `http://127.0.0.1:${server.address().port}/`;
      resolveStart({ url: { href, server }, report });
    });
  });
}

// Request headers in the order and case the browser sent them.
function rawHeaders(req) {
  const out = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) out.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
  return out;
}

// What a website would see, plus pass/fail checks against the profile.
export function analyzeTest(profile, seen) {
  const headers = Array.isArray(seen?.headers) ? seen.headers : [];
  const h = (name) => headers.find(([k]) => k.toLowerCase() === name)?.[1] ?? null;
  const checks = [];
  const check = (ok, label, detail = '') => checks.push({ ok: Boolean(ok), label, detail });
  const ua = h('user-agent') || '';

  check(!/headless/i.test(ua) && !/headless/i.test(seen.userAgent || ''), 'User agent has no "Headless"', ua);
  check(ua === seen.userAgent, 'Header and navigator.userAgent agree');
  check(seen.webdriver !== true, 'navigator.webdriver is not true', String(seen.webdriver));
  if (profile.engine === 'chromium') {
    const chUa = h('sec-ch-ua');
    check(Boolean(chUa), 'Client Hints (sec-ch-ua) are sent', chUa || 'missing');
    if (chUa) {
      check(!/headless/i.test(chUa), 'Client Hints have no "HeadlessChrome" brand', chUa);
      const uaMajor = ua.match(/Chrome\/(\d+)/)?.[1];
      check(!uaMajor || chUa.includes(`v="${uaMajor}"`), 'Client Hints version matches the user agent', `UA ${uaMajor || '?'}`);
    }
  }
  const lang = String(profile.locale || '').split('-')[0].toLowerCase();
  check(String(h('accept-language') || '').toLowerCase().startsWith(lang), 'Accept-Language matches the locale', h('accept-language') || 'missing');
  check(sameTimezone(seen.timezone, profile.timezoneId), 'Timezone matches', seen.timezone);
  check(seen.screen?.width === profile.screen?.width && seen.screen?.height === profile.screen?.height, 'Screen size matches', `${seen.screen?.width}×${seen.screen?.height}`);
  return { ok: checks.every((c) => c.ok), checks, headers, seen };
}
