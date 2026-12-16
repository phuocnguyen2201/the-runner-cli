import { pairKey, normName } from './career.mjs';

// Edit-distance likeness of two already-normalized names: 1 = same, 0 = nothing alike.
function ratio(a, b) {
  const max = Math.max(a.length, b.length);
  if (!max) return 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / max;
}
export const similarity = (a, b) => ratio(normName(a), normName(b));

// Rows that may be one job under a renamed company: company and title both at least `min` alike,
// but not the same (those are folded already by mergeSamePosting). Returns [rowA, rowB] pairs.
// shortcut: compares every pair (O(n²)), fine for a few thousand rows; index by name tokens if it gets slow.
export function similarPairs(out, min = 0.7) {
  const rows = out.map((e) => ({ e, c: normName(e.item.company), t: normName(e.item.title) })).filter((r) => r.c && r.t);
  // The length gap alone caps the likeness, so most pairs skip the edit distance.
  const close = (x, y) => 1 - Math.abs(x.length - y.length) / Math.max(x.length, y.length) >= min && ratio(x, y) >= min;
  const pairs = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const x = rows[i], y = rows[j];
      if (x.c === y.c && x.t === y.t) continue;
      if (close(x.c, y.c) && close(x.t, y.t)) pairs.push([x.e, y.e]);
    }
  }
  return pairs;
}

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
