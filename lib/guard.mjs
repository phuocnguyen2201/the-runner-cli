// Site rules for one Playwright MCP server, enforced by bin/mcp-guard.mjs in front of it:
//   - routing: a site that has its own browser profile may only be opened by that profile's server;
//   - pacing: a minimum gap (plus random jitter) between page loads on the same site;
//   - caps: a maximum number of page loads per site per run.
// Rules file: { server, sites: [{ id, label, patterns, server, minDelaySec, maxPages }], other: { minDelaySec, maxPages } }

// Tools that load a page (counted and paced like a page view).
export const LOAD_TOOLS = new Set(['browser_navigate', 'browser_navigate_back', 'browser_navigate_forward', 'browser_reload']);
// Tools a person does on a page: lightly paced on sites that have pacing.
export const ACTION_TOOLS = new Set([
  'browser_click', 'browser_mouse_click_xy', 'browser_press_key', 'browser_press_sequentially', 'browser_type',
  'browser_fill_form', 'browser_select_option', 'browser_check', 'browser_uncheck', 'browser_hover', 'browser_drag',
  'browser_tabs', 'browser_evaluate', 'browser_run_code_unsafe',
]);

export function hostOf(url) {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

export const hostMatches = (host, pattern) => host === pattern || host.endsWith(`.${pattern}`);

export function siteFor(sites, host) {
  if (!host) return null;
  // the most specific pattern wins (jobs.example.com before example.com)
  let best = null;
  let bestLen = -1;
  for (const s of sites || []) {
    for (const p of s.patterns || []) {
      if (hostMatches(host, p) && p.length > bestLen) {
        best = s;
        bestLen = p.length;
      }
    }
  }
  return best;
}

export class Guard {
  constructor(rules, { now = Date.now, random = Math.random } = {}) {
    this.rules = { server: rules.server, sites: rules.sites || [], other: rules.other || {} };
    this.now = now;
    this.random = random;
    this.state = new Map(); // key -> { lastAt, pages, waitedMs, blocked, label }
    this.current = null; // { key, limits, label } of the page the browser is on
  }

  limitsFor(host) {
    const site = siteFor(this.rules.sites, host);
    if (site) return { site, key: `site:${site.id}`, label: site.label, limits: site };
    return { site: null, key: `host:${host}`, label: host, limits: this.rules.other };
  }

  st(key, label) {
    if (!this.state.has(key)) this.state.set(key, { label, lastAt: 0, pages: 0, waitedMs: 0, blocked: 0 });
    return this.state.get(key);
  }

  // Gap before the next action on `key`: the minimum plus up to 50% random jitter, measured from the last one.
  pace(st, sec) {
    if (!(sec > 0)) {
      st.lastAt = this.now();
      return 0;
    }
    const gap = sec * 1000 * (1 + this.random() * 0.5);
    const wait = st.lastAt ? Math.max(0, st.lastAt + gap - this.now()) : 0;
    st.lastAt = this.now() + wait;
    st.waitedMs += wait;
    return Math.round(wait);
  }

  // Decide about a tools/call before it reaches the browser: { block: "message" } or { waitMs }.
  before(name, args = {}) {
    const url = typeof args?.url === 'string' ? args.url : null; // browser_navigate, browser_tabs {action:"new", url}
    const isLoad = LOAD_TOOLS.has(name) || (url && name === 'browser_tabs');
    if (!isLoad && !ACTION_TOOLS.has(name)) return { waitMs: 0 };

    let target = this.current;
    if (url) {
      const host = hostOf(url);
      if (!host) return { waitMs: 0 }; // about:, data:, file: and friends
      target = this.limitsFor(host);
      if (target.site && target.site.server !== this.rules.server) {
        this.st(target.key, target.label).blocked++;
        return {
          block: `${target.label} (${host}) has its own browser profile. Open it with mcp__${target.site.server}__browser_navigate instead. This browser must not visit it.`,
          key: target.key,
        };
      }
    }
    if (!target) return { waitMs: 0 };
    const st = this.st(target.key, target.label);

    if (isLoad) {
      const max = Number(target.limits.maxPages) || 0;
      if (max && st.pages >= max) {
        st.blocked++;
        return { block: `Page limit reached for ${target.label}: ${max} page loads per run. Do not load more pages on this site in this run; continue with other sources and note it in the result.`, key: target.key };
      }
      const waitMs = this.pace(st, Number(target.limits.minDelaySec) || 0);
      st.pages++;
      if (url) this.current = target;
      return { waitMs, key: target.key };
    }
    // Clicks and typing: a short human pause, only on sites that are paced at all.
    const paced = Number(target.limits.minDelaySec) > 0;
    return { waitMs: paced ? this.pace(st, 0.8) : 0, key: target.key };
  }

  // Follow the page the browser ended up on (a click can change sites), from the tool's text result.
  after(resultText) {
    const m = String(resultText || '').match(/Page URL: (\S+)/);
    const host = m && hostOf(m[1]);
    if (host) this.current = this.limitsFor(host);
  }

  summary() {
    return [...this.state.values()].map((s) => ({ site: s.label, pages: s.pages, waitedSec: Math.round(s.waitedMs / 1000), blocked: s.blocked }));
  }
}
