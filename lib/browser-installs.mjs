// Installing and removing browser builds. Each Playwright release ships exactly one Chromium and one
// Firefox build. `npx playwright@<version> install <engine>` puts it in the shared Playwright cache
// (~/.cache/ms-playwright/<engine>-<revision>), next to the builds that are already there.
//
// Release list: npm registry (playwright-core versions) + each version's browsers.json from jsDelivr,
// cached in <browsersDir>/releases.json. A version's browsers.json never changes, so only new ones are fetched.
import { spawn } from 'node:child_process';
import { openSync, closeSync, readFileSync, existsSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { readJson, writeJsonAtomic } from './config.mjs';
import { httpError } from './files.mjs';
import { ENGINES, playwrightCacheDir, detectBrowsers, readBrowsers } from './browsers.mjs';

const REGISTRY = 'https://registry.npmjs.org/playwright-core';
const BROWSERS_JSON = (v) => `https://cdn.jsdelivr.net/npm/playwright-core@${v}/browsers.json`;
const RELEASES_TTL = 12 * 3600 * 1000;
const MAX_RELEASES = 24; // newest minor versions listed
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const INSTALL_TIMEOUT = 20 * 60 * 1000;

const releasesFile = (cfg) => join(cfg.browsersDir, 'releases.json');

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

// Newest patch of each minor version, newest first: ["1.65.1", "1.64.1", ...].
export function pickVersions(all, limit = MAX_RELEASES) {
  const byMinor = new Map();
  for (const v of all) {
    if (!VERSION_RE.test(v)) continue;
    const [maj, min, patch] = v.split('.').map(Number);
    const key = `${maj}.${min}`;
    const cur = byMinor.get(key);
    if (!cur || patch > cur.patch) byMinor.set(key, { v, maj, min, patch });
  }
  return [...byMinor.values()].sort((a, b) => b.maj - a.maj || b.min - a.min).slice(0, limit).map((x) => x.v);
}

// { chromium: { revision, browserVersion }, firefox: {...} } from a browsers.json.
export function parseBrowsersJson(data) {
  const out = {};
  for (const b of data?.browsers || []) {
    if (ENGINES.includes(b.name) && b.revision && b.browserVersion) out[b.name] = { revision: String(b.revision), browserVersion: String(b.browserVersion) };
  }
  return out;
}

// [{ version, published?, chromium: {revision, browserVersion}, firefox: {...} }], newest first.
export async function listReleases(cfg, { refresh = false } = {}) {
  const cache = readJson(releasesFile(cfg), null);
  if (!refresh && cache?.fetchedAt && Date.now() - Date.parse(cache.fetchedAt) < RELEASES_TTL) return cache;

  const known = new Map((cache?.releases || []).map((r) => [r.version, r]));
  let meta;
  try {
    meta = await fetchJson(REGISTRY, { Accept: 'application/vnd.npm.install-v1+json' });
  } catch (err) {
    if (cache) return { ...cache, error: `Could not refresh the list: ${err.message}` };
    throw httpError(502, `Could not load Playwright releases: ${err.message}`);
  }
  const versions = pickVersions(Object.keys(meta.versions || {}));
  const releases = [];
  for (let i = 0; i < versions.length; i += 6) {
    const batch = await Promise.all(versions.slice(i, i + 6).map(async (version) => {
      if (known.has(version)) return known.get(version);
      try {
        return { version, ...parseBrowsersJson(await fetchJson(BROWSERS_JSON(version))) };
      } catch {
        return null; // try again on the next refresh
      }
    }));
    releases.push(...batch.filter(Boolean));
  }
  const out = { fetchedAt: new Date().toISOString(), latest: meta['dist-tags']?.latest ?? null, releases };
  writeJsonAtomic(releasesFile(cfg), out);
  return out;
}

// Releases annotated with what is installed and which profiles use it.
export function annotateReleases(cfg, releases) {
  const detected = detectBrowsers();
  const profiles = readBrowsers(cfg).profiles;
  return releases.map((r) => {
    const out = { version: r.version };
    for (const engine of ENGINES) {
      if (!r[engine]) continue;
      const build = `${engine}-${r[engine].revision}`;
      const inst = detected.find((d) => d.source === 'playwright' && d.build === build);
      out[engine] = { ...r[engine], build, installed: Boolean(inst), path: inst?.path ?? null, usedBy: inst ? profiles.filter((p) => p.executablePath === inst.path).map((p) => p.label) : [] };
    }
    return out;
  });
}

// ── install (one at a time, output in <browsersDir>/install.log) ──────────

let task = null; // { engine, version, state: running|done|failed, startedAt, finishedAt, code, pid }
let stopTask = null; // ends the running install's process group

const logFile = (cfg) => join(cfg.browsersDir, 'install.log');
const taskFile = (cfg) => join(cfg.browsersDir, 'install.json');

export function startInstall(cfg, { engine, version }, releases) {
  if (task?.state === 'running') throw httpError(409, `Already installing ${task.engine} from Playwright ${task.version}.`);
  if (!ENGINES.includes(engine)) throw httpError(400, `engine must be one of: ${ENGINES.join(', ')}`);
  if (!VERSION_RE.test(String(version))) throw httpError(400, 'version must look like 1.50.1');
  const rel = releases.find((r) => r.version === version);
  if (!rel?.[engine]) throw httpError(400, `Playwright ${version} is not in the release list (refresh it first)`);

  mkdirSync(cfg.browsersDir, { recursive: true });
  const fd = openSync(logFile(cfg), 'w');
  const home = process.env.HOME || homedir();
  const child = spawn('npx', ['-y', `playwright@${version}`, 'install', engine], {
    cwd: cfg.browsersDir,
    env: { ...process.env, PATH: [process.env.PATH, `${home}/.local/bin`, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':') },
    stdio: ['ignore', fd, fd],
    detached: true, // own process group: npx, npm and Playwright's download helper stop together
  });
  closeSync(fd);
  const killGroup = (signal) => { try { process.kill(-child.pid, signal); } catch {} };
  let stopReason = null;
  stopTask = (reason) => {
    if (stopReason) return;
    stopReason = reason;
    killGroup('SIGTERM');
    setTimeout(() => killGroup('SIGKILL'), 5000).unref();
  };
  const timer = setTimeout(() => stopTask(`no result after ${INSTALL_TIMEOUT / 60000} minutes`), INSTALL_TIMEOUT);
  timer.unref();
  task = {
    engine, version, build: `${engine}-${rel[engine].revision}`, browserVersion: rel[engine].browserVersion,
    state: 'running', startedAt: new Date().toISOString(), finishedAt: null, code: null, pid: child.pid,
  };
  writeJsonAtomic(taskFile(cfg), task);
  const finish = (code, error) => {
    clearTimeout(timer);
    if (task?.pid !== child.pid || task.state !== 'running') return;
    error ||= stopReason;
    const installed = detectBrowsers({ fresh: true }).some((d) => d.build === task.build);
    task = { ...task, state: code === 0 && installed ? 'done' : 'failed', code, finishedAt: new Date().toISOString(), error: error || (code === 0 && !installed ? 'finished, but the browser was not found in the Playwright cache' : null) };
    writeJsonAtomic(taskFile(cfg), task);
  };
  child.on('close', (code) => finish(code));
  child.on('error', (err) => finish(-1, `could not run npx: ${err.message}`));
  return installStatus(cfg);
}

export function cancelInstall() {
  if (task?.state !== 'running' || !stopTask) throw httpError(409, 'no install is running');
  stopTask('cancelled');
}

// Current or last install with the end of its output (progress bars collapsed to their last state).
export function installStatus(cfg) {
  const t = task || readJson(taskFile(cfg), null);
  if (!t) return null;
  const state = t.state === 'running' && !task ? 'failed' : t.state; // the server restarted mid-install
  let log = '';
  try {
    log = readFileSync(logFile(cfg), 'utf8');
  } catch {}
  // Keep only the newest progress bar of each download, and drop Playwright's "add it to your project" banner.
  const isBar = (l) => /^\|.*\|\s+\d+% of /.test(l);
  const rows = log.split('\n').map((l) => l.split('\r').filter(Boolean).pop() || '')
    .filter((l, i, all) => !(isBar(l) && isBar(all[i + 1] || '')))
    .filter((l) => !/^[║╔╚]/.test(l.trim()));
  log = rows.join('\n').trim().split('\n').slice(-30).join('\n');
  return { ...t, state, log };
}

// ── remove a Playwright build ──────────────────────────────────────────────

export function removeBuild(cfg, build) {
  if (!/^(chromium|firefox)-\d+$/.test(String(build))) throw httpError(400, 'invalid build name');
  if (task?.state === 'running' && task.build === build) throw httpError(409, 'that build is being installed');
  const cache = resolve(playwrightCacheDir());
  const dir = resolve(cache, build);
  if (!dir.startsWith(cache + sep) || !existsSync(dir) || !statSync(dir).isDirectory()) throw httpError(404, 'build not found');
  const users = readBrowsers(cfg).profiles.filter((p) => resolve(p.executablePath).startsWith(dir + sep));
  if (users.length) throw httpError(409, `Used by ${users.map((p) => p.label).join(', ')}. Switch those profiles to another version first.`);
  rmSync(dir, { recursive: true, force: true });
  detectBrowsers({ fresh: true });
}
