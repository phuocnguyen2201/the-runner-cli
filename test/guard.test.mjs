import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Guard, siteFor, hostOf } from '../lib/guard.mjs';
import { saveProfile, saveSite, savePacing, deleteProfile, prepareRunBrowser, extendAllowedTools, normalizeSite } from '../lib/browsers.mjs';
import { pickVersions, parseBrowsersJson } from '../lib/browser-installs.mjs';

const sites = [
  { id: 'li', label: 'LinkedIn', patterns: ['linkedin.com'], server: 'playwright_li', minDelaySec: 10, maxPages: 2 },
  { id: 'jobs', label: 'Jobs', patterns: ['jobs.example.com'], server: 'playwright', minDelaySec: 0, maxPages: 0 },
  { id: 'ex', label: 'Example', patterns: ['example.com'], server: 'playwright', minDelaySec: 4, maxPages: 0 },
];

function clock() {
  let t = 1_000_000;
  return { now: () => t, tick: (ms) => { t += ms; } };
}

test('site matching: subdomains, most specific pattern wins, only http(s)', () => {
  assert.equal(siteFor(sites, 'www.linkedin.com').id, 'li');
  assert.equal(siteFor(sites, 'jobs.example.com').id, 'jobs');
  assert.equal(siteFor(sites, 'example.com').id, 'ex');
  assert.equal(siteFor(sites, 'notlinkedin.com'), null);
  assert.equal(hostOf('file:///etc/passwd'), null);
  assert.equal(hostOf('https://WWW.LinkedIn.com/jobs'), 'www.linkedin.com');
});

test('guard routes a sticky site only to its own server', () => {
  const g = new Guard({ server: 'playwright', sites, other: {} });
  const d = g.before('browser_navigate', { url: 'https://www.linkedin.com/jobs' });
  assert.match(d.block, /mcp__playwright_li__browser_navigate/);
  assert.equal(g.before('browser_tabs', { action: 'new', url: 'https://linkedin.com/' }).block != null, true, 'new tab with a URL is a load too');
  const own = new Guard({ server: 'playwright_li', sites, other: {} });
  assert.equal(own.before('browser_navigate', { url: 'https://www.linkedin.com/jobs' }).block, undefined);
});

test('guard paces page loads with jitter and caps them per run', () => {
  const c = clock();
  const g = new Guard({ server: 'playwright_li', sites, other: {} }, { now: c.now, random: () => 0.5 });
  assert.equal(g.before('browser_navigate', { url: 'https://linkedin.com/a' }).waitMs, 0, 'first load does not wait');
  c.tick(3000);
  // 10s minimum + 25% jitter (random 0.5 × 50%) = 12.5s after the last load, 3s already passed
  assert.equal(g.before('browser_navigate', { url: 'https://linkedin.com/b' }).waitMs, 9500);
  c.tick(20_000);
  assert.match(g.before('browser_navigate', { url: 'https://linkedin.com/c' }).block, /Page limit reached for LinkedIn: 2/);
  assert.deepEqual(g.summary(), [{ site: 'LinkedIn', pages: 2, waitedSec: 10, blocked: 1 }]);
});

test('clicks on a paced site get a short pause; unpaced sites and other tools pass straight through', () => {
  const c = clock();
  const g = new Guard({ server: 'playwright', sites, other: {} }, { now: c.now, random: () => 0 });
  g.before('browser_navigate', { url: 'https://example.com/' });
  assert.equal(g.before('browser_click', { ref: 'e1' }).waitMs, 800);
  assert.equal(g.before('browser_snapshot', {}).waitMs, 0);
  g.before('browser_navigate', { url: 'https://jobs.example.com/' });
  assert.equal(g.before('browser_click', { ref: 'e2' }).waitMs, 0);
});

test('guard follows the page URL from tool results and uses "other" limits per host', () => {
  const c = clock();
  const g = new Guard({ server: 'playwright', sites, other: { minDelaySec: 2, maxPages: 1 } }, { now: c.now, random: () => 0 });
  g.before('browser_navigate', { url: 'https://a.test/' });
  assert.match(g.before('browser_navigate', { url: 'https://a.test/2' }).block, /a\.test: 1 page loads/);
  assert.equal(g.before('browser_navigate', { url: 'https://b.test/' }).block, undefined, 'limits are per host');
  g.after('### Page\n- Page URL: https://example.com/x\n');
  assert.equal(g.current.label, 'Example');
});

test('site rules: validation, normalisation, no shared domains', () => {
  const s = normalizeSite({ id: 'x', label: 'LI', patterns: 'https://www.LinkedIn.com/jobs, *.licdn.com', minDelaySec: 5 }, []);
  assert.deepEqual(s.patterns, ['linkedin.com', 'licdn.com']);
  assert.throws(() => normalizeSite({ id: 'x', label: 'x', patterns: 'not a domain' }, []), /not a domain/);
  assert.throws(() => normalizeSite({ id: 'x', label: 'x', patterns: 'a.com', minDelaySec: 999 }, []), /0-300/);
  assert.throws(() => normalizeSite({ id: 'x', label: 'x', patterns: 'a.com', profileId: 'nope' }, []), /unknown browser profile/);
});

test('allowedTools are repeated for each extra Playwright server', () => {
  assert.equal(extendAllowedTools('Read,mcp__playwright__*', 'playwright', ['playwright_li']), 'Read,mcp__playwright__*,mcp__playwright_li__*');
  assert.equal(extendAllowedTools('mcp__playwright__browser_navigate', 'playwright', ['pw_a']), 'mcp__playwright__browser_navigate,mcp__pw_a__browser_navigate');
  assert.equal(extendAllowedTools('Read', 'playwright', []), 'Read');
});

test('run setup: one guarded server per profile, sticky sites routed, rules in the prompt', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  const cfg = { browsersDir: join(root, 'b'), mcpConfig: join(root, 'mcp.json') };
  writeFileSync(cfg.mcpConfig, JSON.stringify({ mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest', '--headless'] }, other: { command: 'x' } } }));
  const base = { engine: 'chromium', executablePath: process.execPath, locale: 'en-US', timezoneId: 'Europe/Helsinki', screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 945 } };
  saveProfile(cfg, null, { ...base, label: 'Main' });
  saveProfile(cfg, null, { ...base, label: 'LinkedIn browser' });
  saveSite(cfg, null, { label: 'LinkedIn', patterns: 'linkedin.com', profileId: 'linkedin-browser', minDelaySec: 8, maxPages: 30 });
  saveSite(cfg, null, { label: 'Duunitori', patterns: 'duunitori.fi', minDelaySec: 3 });
  savePacing(cfg, null, { minDelaySec: 2, maxPages: 0 });
  assert.throws(() => deleteProfile(cfg, null, 'linkedin-browser'), /Change those site rules first/);

  const dir = join(root, 'run');
  const r = prepareRunBrowser(cfg, null, dir);
  assert.deepEqual(r.extraServers, ['playwright_linkedin_browser']);
  assert.deepEqual(r.servers.map((s) => s.sites), [['Duunitori'], ['LinkedIn']]);
  const mcp = JSON.parse(readFileSync(r.mcpPath, 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['playwright', 'other', 'playwright_linkedin_browser']);
  const li = mcp.mcpServers.playwright_linkedin_browser;
  assert.equal(li.command, process.execPath);
  assert.match(li.args[0], /bin\/mcp-guard\.mjs$/);
  assert.deepEqual(li.args.slice(2), ['--', 'npx', '@playwright/mcp@latest', '--config', join(dir, 'playwright-linkedin-browser.json')]);
  assert.deepEqual(mcp.mcpServers.other, { command: 'x' }, 'other servers are untouched');
  const rules = JSON.parse(readFileSync(join(dir, 'guard-playwright.json'), 'utf8'));
  assert.equal(rules.sites.find((s) => s.id === 'linkedin').server, 'playwright_linkedin_browser');
  assert.deepEqual(rules.other, { minDelaySec: 2, maxPages: 0 });
  assert.match(r.prompt, /LinkedIn \(linkedin\.com\): use the mcp__playwright_linkedin_browser__\* tools/);
  assert.match(r.prompt, /Duunitori: at least 3s between page loads/);

  // a job that picks the sticky profile as its main browser needs no extra server
  const r2 = prepareRunBrowser(cfg, 'linkedin-browser', join(root, 'run2'));
  assert.deepEqual(r2.extraServers, []);
  assert.equal(r2.browser.id, 'linkedin-browser');
});

test('release list helpers', () => {
  assert.deepEqual(pickVersions(['1.49.0', '1.50.0', '1.50.1', '1.51.0-beta-1', '1.51.0', '0.9.0'], 2), ['1.51.0', '1.50.1']);
  assert.deepEqual(parseBrowsersJson({ browsers: [
    { name: 'chromium', revision: '1155', browserVersion: '133.0.6943.16' },
    { name: 'chromium-tip-of-tree', revision: '1293', browserVersion: '133.0.6943.0' },
    { name: 'firefox', revision: '1471', browserVersion: '134.0' },
  ] }), { chromium: { revision: '1155', browserVersion: '133.0.6943.16' }, firefox: { revision: '1471', browserVersion: '134.0' } });
});
