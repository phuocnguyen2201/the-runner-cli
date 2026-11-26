import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseVersion, resolveUserAgent, checkProfile, buildPlaywrightConfig, findPlaywrightServer, deriveMcpConfig,
  saveProfile, readBrowsers, setDefaultProfile, deleteProfile, prepareRunBrowser, analyzeTest, validTimezone, sameTimezone,
} from '../lib/browsers.mjs';

const chromium = {
  id: 'chr', label: 'Chromium', engine: 'chromium', executablePath: '/x/chrome', product: 'Chromium', version: '131.0.6778.85',
  userAgent: 'auto', locale: 'en-US', timezoneId: 'Europe/Helsinki',
  screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 945 }, deviceScaleFactor: 1,
  headless: true, persistent: true, hideWebdriver: true, enabled: true,
};
const info = { product: 'Chromium', version: '131.0.6778.85', major: 131 };

function tmpCfg() {
  const dir = mkdtempSync(join(tmpdir(), 'browsers-'));
  return { browsersDir: join(dir, 'browsers'), dir };
}

test('version strings from --version', () => {
  assert.deepEqual(parseVersion('Chromium 131.0.6778.85 built on Debian 12.8, running on Debian 12.8\n'), { product: 'Chromium', version: '131.0.6778.85', major: 131 });
  assert.deepEqual(parseVersion('Google Chrome for Testing 143.0.7499.4'), { product: 'Google Chrome for Testing', version: '143.0.7499.4', major: 143 });
  assert.deepEqual(parseVersion('Mozilla Firefox 132.0'), { product: 'Firefox', version: '132.0', major: 132 });
  assert.equal(parseVersion('no version here'), null);
});

test('automatic user agent is the real major version without "Headless"', () => {
  assert.equal(resolveUserAgent(chromium, info, 'linux'), 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
  assert.match(resolveUserAgent(chromium, info, 'darwin'), /Macintosh; Intel Mac OS X 10_15_7/);
  assert.match(resolveUserAgent(chromium, { ...info, product: 'Microsoft Edge' }, 'linux'), /Edg\/131\.0\.0\.0$/);
  assert.equal(resolveUserAgent({ ...chromium, engine: 'firefox' }, info, 'linux'), null);
  assert.equal(resolveUserAgent({ ...chromium, userAgent: 'Custom/1.0 something long enough' }, info), 'Custom/1.0 something long enough');
});

test('consistency warnings', () => {
  const opts = { info, platform: 'linux', timezone: 'Europe/Helsinki', env: {} };
  assert.deepEqual(checkProfile(chromium, opts), []);
  const texts = (p, o = opts) => checkProfile(p, o).map((w) => w.text).join('\n');
  assert.match(texts({ ...chromium, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }), /claims Windows/);
  assert.match(texts({ ...chromium, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' }), /claims version 140/);
  assert.match(texts({ ...chromium, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0 Safari/537.36' }), /Headless/);
  assert.match(texts({ ...chromium, timezoneId: 'America/New_York' }), /differs from the server/);
  assert.match(texts({ ...chromium, headless: false }), /needs a display/);
  assert.match(texts(chromium, { ...opts, info: null }), /not found/);
});

test('timezone validation', () => {
  assert.ok(validTimezone('Europe/Helsinki'));
  assert.ok(!validTimezone('Mars/Olympus'));
  assert.ok(!validTimezone('../etc'));
  assert.ok(sameTimezone('Asia/Saigon', 'Asia/Ho_Chi_Minh'));
  assert.ok(!sameTimezone('Europe/Helsinki', 'Europe/Berlin'));
});

test('playwright config for a persistent chromium profile', () => {
  const cfg = { browsersDir: '/b' };
  const pw = buildPlaywrightConfig(cfg, chromium, { info }).browser;
  assert.equal(pw.browserName, 'chromium');
  assert.equal(pw.isolated, false);
  assert.equal(pw.userDataDir, '/b/chr/profile');
  assert.equal(pw.launchOptions.executablePath, '/x/chrome');
  assert.deepEqual(pw.launchOptions.args, ['--disable-blink-features=AutomationControlled']);
  assert.deepEqual(pw.launchOptions.ignoreDefaultArgs, ['--enable-automation']);
  assert.match(pw.contextOptions.userAgent, /Chrome\/131\.0\.0\.0/);
  assert.equal(pw.contextOptions.timezoneId, 'Europe/Helsinki');
  assert.deepEqual(pw.contextOptions.screen, { width: 1920, height: 1080 });

  const iso = buildPlaywrightConfig(cfg, chromium, { info, isolated: true }).browser;
  assert.equal(iso.isolated, true);
  assert.equal(iso.userDataDir, undefined);
  const ff = buildPlaywrightConfig(cfg, { ...chromium, engine: 'firefox' }, { info }).browser;
  assert.equal(ff.contextOptions.userAgent, undefined);
  assert.equal(ff.launchOptions.args, undefined);
  assert.match(ff.initScript[0], /lib\/init\/hide-webdriver\.js$/);
});

test('MCP config: find the Playwright server and replace its browser flags', () => {
  const mcp = { mcpServers: {
    other: { command: 'node', args: ['x.js'] },
    pw: { command: 'npx', args: ['@playwright/mcp@latest', '--headless', '--browser', 'chrome', '--user-agent=Foo', '--isolated', '--caps', 'vision'] },
  } };
  assert.equal(findPlaywrightServer(mcp), 'pw');
  assert.equal(findPlaywrightServer(mcp, 'other'), 'other');
  assert.equal(findPlaywrightServer({ mcpServers: {} }), null);
  const out = deriveMcpConfig(mcp, 'pw', '/r/playwright.json');
  assert.deepEqual(out.mcpServers.pw.args, ['@playwright/mcp@latest', '--caps', 'vision', '--config', '/r/playwright.json']);
  assert.deepEqual(mcp.mcpServers.pw.args.length, 8, 'original is not modified');
});

test('store: create, default, revision check, delete', () => {
  const cfg = tmpCfg();
  const input = { ...chromium, id: undefined, label: 'Chromium · Helsinki', executablePath: process.execPath };
  const { store, profile } = saveProfile(cfg, 0, input);
  assert.equal(profile.id, 'chromium-helsinki');
  assert.equal(store.defaultId, 'chromium-helsinki', 'first profile becomes the default');
  assert.equal(store.rev, 1);
  assert.throws(() => saveProfile(cfg, 0, input), /changed somewhere else/);
  const second = saveProfile(cfg, 1, input).profile;
  assert.equal(second.id, 'chromium-helsinki-2');
  assert.throws(() => saveProfile(cfg, null, { ...input, locale: 'not a locale!' }), /locale/);
  assert.throws(() => saveProfile(cfg, null, { ...input, executablePath: '/nope/chrome' }), /no executable/);
  assert.throws(() => saveProfile(cfg, null, { ...input, viewport: { width: 4000, height: 900 } }), /viewport width/);
  setDefaultProfile(cfg, null, second.id);
  assert.equal(readBrowsers(cfg).defaultId, second.id);
  deleteProfile(cfg, null, second.id);
  assert.equal(readBrowsers(cfg).defaultId, null, 'deleting the default clears it');
  assert.equal(readBrowsers(cfg).profiles.length, 1);
});

test('run setup writes playwright.json + mcp.json for the default profile', () => {
  const cfg = tmpCfg();
  const runDir = join(cfg.dir, 'run');
  cfg.mcpConfig = join(cfg.dir, 'mcp.json');
  // node prints "v26.x.y" for --version, which is enough to stand in for a browser binary here
  saveProfile(cfg, null, { ...chromium, id: undefined, label: 'Test', executablePath: process.execPath });

  assert.match(prepareRunBrowser(cfg, null, runDir).notes[0], /cannot read mcpConfig/);
  writeFileSync(cfg.mcpConfig, JSON.stringify({ mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp@latest', '--headless'] } } }));

  const r = prepareRunBrowser(cfg, 'missing', runDir);
  assert.match(r.notes[0], /missing or disabled/);
  assert.equal(r.browser.id, 'test');
  const mcp = JSON.parse(readFileSync(r.mcpPath, 'utf8'));
  assert.deepEqual(mcp.mcpServers.playwright.args, ['@playwright/mcp@latest', '--config', join(runDir, 'playwright.json')]);
  const pw = JSON.parse(readFileSync(join(runDir, 'playwright.json'), 'utf8'));
  assert.equal(pw.browser.userDataDir, join(cfg.browsersDir, 'test', 'profile'));
  assert.ok(existsSync(pw.browser.userDataDir));
});

test('test analysis flags headless and webdriver leaks', () => {
  const good = {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    webdriver: false, timezone: 'Europe/Helsinki', screen: { width: 1920, height: 1080 },
  };
  good.headers = [['User-Agent', good.userAgent], ['sec-ch-ua', '"Chromium";v="131", "Not_A Brand";v="24"'], ['Accept-Language', 'en-US']];
  assert.equal(analyzeTest(chromium, good).ok, true);

  const bad = { ...good, webdriver: true, headers: [['User-Agent', 'HeadlessChrome/131'], ['Accept-Language', 'fi-FI']] };
  const failed = analyzeTest(chromium, bad).checks.filter((c) => !c.ok).map((c) => c.label);
  assert.ok(failed.includes('User agent has no "Headless"'));
  assert.ok(failed.includes('navigator.webdriver is not true'));
  assert.ok(failed.includes('Client Hints (sec-ch-ua) are sent'));
  assert.ok(failed.includes('Accept-Language matches the locale'));
});
