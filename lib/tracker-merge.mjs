import { pairKey } from './career.mjs';

// One job is often posted on several platforms (company site, LinkedIn, Työmarkkinatori…),
// each with its own URL and so its own item key. Rows with the same company + title are the
// same job: fold them into one row that keeps the best state of each action, the earliest
// scan date and the list of places it was posted. The other keys stay readable as `aliases`.
const STATE_RANK = { done: 5, running: 4, queued: 3, failed: 2, cancelled: 1 };
const stateRank = (s) => (s ? STATE_RANK[s.state] ?? 0.5 : -1);
const stateTime = (s) => Date.parse(s?.at || s?.finishedAt || s?.startedAt || '') || 0;
const hostOf = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return null; } };

export function mergeSamePosting(out, actions) {
  const groups = new Map();
  for (const e of out) {
    const pk = pairKey(e.item.company, e.item.title);
    if (pk.startsWith('|') || pk.endsWith('|')) continue; // needs both a company and a title
    if (!groups.has(pk)) groups.set(pk, []);
    groups.get(pk).push(e);
  }
  const drop = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const filled = (e) => Object.values(e.states).filter(Boolean).length;
    const scanned = (e) => Date.parse(e.scannedAt || '') || Infinity;
    // Main row: one whose buttons work (has a run), then the most progress, then the oldest.
    group.sort((a, b) => (b.runId != null) - (a.runId != null) || filled(b) - filled(a) || scanned(a) - scanned(b));
    const [main, ...rest] = group;
    main.aliases = rest.map((e) => e.key);
    main.sources = [];
    for (const e of group) {
      if (e.item.url && !main.sources.some((x) => x.url === e.item.url)) main.sources.push({ url: e.item.url, host: hostOf(e.item.url) });
    }
    for (const e of rest) {
      for (const [k, v] of Object.entries(e.item)) if (!main.item[k]) main.item[k] = v;
      for (const a of actions) {
        const mine = main.states[a.id], theirs = e.states[a.id];
        const r = stateRank(theirs) - stateRank(mine);
        // Equal states: the first time something was done (applied), the latest job (evaluation).
        const newer = theirs && (a.type === 'command' ? stateTime(theirs) < stateTime(mine) : stateTime(theirs) > stateTime(mine));
        if (r > 0 || (r === 0 && newer)) main.states[a.id] = theirs;
      }
      if (e.scannedAt && (!main.scannedAt || Date.parse(e.scannedAt) < Date.parse(main.scannedAt))) main.scannedAt = e.scannedAt;
      if (!main.outcome && e.outcome) main.outcome = e.outcome;
      if (e.revisions.length) {
        main.revisions = [...main.revisions, ...e.revisions].sort((x, y) => x.date.localeCompare(y.date));
      }
      main.text = [main.text, e.text].filter(Boolean).join('\n');
      drop.add(e);
    }
  }
  if (drop.size) out.splice(0, out.length, ...out.filter((e) => !drop.has(e)));
}
