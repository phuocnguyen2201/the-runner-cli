// Item actions: buttons on the individual results (meta.json "items") of a run.
//   type "command": run a program in projectDir with {item, note, date} as JSON on stdin.
//   type "job":     start a queued runner job (e.g. evaluate this item) linked to the item.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './config.mjs';

const COMMAND_TIMEOUT_MS = 60_000;

export function itemActions(cfg) {
  return (Array.isArray(cfg.itemActions) ? cfg.itemActions : [])
    .filter((a) => a && /^[\w-]+$/.test(a.id || '') && ['command', 'job'].includes(a.type))
    .map((a) => ({
      id: a.id,
      type: a.type,
      label: a.label || a.id,
      doneLabel: a.doneLabel || a.label || a.id,
      runningLabel: a.runningLabel || 'Running…',
      askNote: Boolean(a.askNote),
      command: a.command,
      promptFile: a.promptFile,
      request: a.request,
    }));
}

// Public view of the actions (no commands or paths).
export const publicActions = (cfg) =>
  itemActions(cfg).map(({ id, type, label, doneLabel, runningLabel, askNote }) => ({ id, type, label, doneLabel, runningLabel, askNote }));

// Stable key for an item across runs: normalized URL, else title|company.
export function itemKey(item) {
  const url = String(item?.url || '').trim();
  if (/^https?:\/\//i.test(url)) {
    try {
      const u = new URL(url);
      return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    } catch {}
  }
  return `${String(item?.title || '').trim().toLowerCase()}|${String(item?.company || '').trim().toLowerCase()}`;
}

// Only short scalar fields survive; everything is a string.
export function cleanItem(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[\w-]{1,40}$/.test(k)) continue;
    if (v == null || typeof v === 'object') continue;
    out[k] = String(v).replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  return out;
}

export function fillTemplate(template, item) {
  return String(template || '')
    .replace(/\{(\w+)\}/g, (_, k) => item[k] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

// ── state store: runs/items.json ───────────────────────────────────────────

const storeFile = (cfg) => cfg.itemsFile ?? join(cfg.runsDir, 'items.json');

export function readStore(cfg) {
  return readJson(storeFile(cfg), {});
}

// `extra` (e.g. _item / _src snapshots) is merged into the entry so the tracker still knows
// the item if its run folder is deleted later.
export function updateItemState(cfg, key, actionId, state, extra = null) {
  const store = readStore(cfg);
  store[key] = { ...(store[key] || {}), ...(extra || {}), [actionId]: state };
  writeJsonAtomic(storeFile(cfg), store);
  return store[key];
}

// Drop one action's state from these keys (e.g. un-apply a job saved under several URLs).
export function clearItemState(cfg, keys, actionId) {
  const store = readStore(cfg);
  for (const key of keys) if (store[key]) delete store[key][actionId];
  writeJsonAtomic(storeFile(cfg), store);
}

// The user's own company/title/description for these keys (one job under a renamed company):
// shown instead of what the run found, so the keys share a name and fold into one row.
export function setItemEdit(cfg, keys, edit) {
  const store = readStore(cfg);
  for (const key of keys) store[key] = { ...(store[key] || {}), _edit: edit };
  writeJsonAtomic(storeFile(cfg), store);
}

// Two rows the user said are different jobs: never suggest them as a pair again.
export function markDistinct(cfg, a, b) {
  const store = readStore(cfg);
  for (const [k, other] of [[a, b], [b, a]]) {
    const list = store[k]?._distinct || [];
    if (!list.includes(other)) store[k] = { ...(store[k] || {}), _distinct: [...list, other] };
  }
  writeJsonAtomic(storeFile(cfg), store);
}

// Outcome of a tracked item (ghosted / rejected), kept under "_status"; null clears it.
export const OUTCOMES = ['ghosted', 'rejected'];

export function setItemOutcome(cfg, key, outcome) {
  const store = readStore(cfg);
  const entry = { ...(store[key] || {}) };
  if (outcome) entry._status = outcome;
  else delete entry._status;
  store[key] = entry;
  writeJsonAtomic(storeFile(cfg), store);
  return entry._status ?? null;
}

// "Revised" events (the company came back), kept as a list under "_revisions", oldest first.
export function changeRevisions(cfg, key, fn) {
  const store = readStore(cfg);
  const entry = { ...(store[key] || {}) };
  const list = fn(Array.isArray(entry._revisions) ? [...entry._revisions] : []);
  if (list.length) entry._revisions = list;
  else delete entry._revisions;
  store[key] = entry;
  writeJsonAtomic(storeFile(cfg), store);
  return list;
}

// The same job saved under several keys (one per platform URL): move the outcome and the
// revisions of `aliases` onto `key`, so edits made on the merged tracker row stick.
export function mergeKeysInto(cfg, key, aliases) {
  const store = readStore(cfg);
  const main = { ...(store[key] || {}) };
  let changed = false;
  for (const alias of aliases) {
    const other = store[alias];
    if (!other || alias === key) continue;
    if (other._status && !main._status) main._status = other._status;
    if (Array.isArray(other._revisions) && other._revisions.length) {
      main._revisions = [...(main._revisions || []), ...other._revisions]
        .sort((a, b) => a.date.localeCompare(b.date) || String(a.at).localeCompare(String(b.at)));
    }
    if (other._status || other._revisions) {
      const rest = { ...other };
      delete rest._status;
      delete rest._revisions;
      store[alias] = rest;
      changed = true;
    }
  }
  if (!changed) return;
  store[key] = main;
  writeJsonAtomic(storeFile(cfg), store);
}

// ── command actions ────────────────────────────────────────────────────────

export function runCommandAction(cfg, action, payload) {
  return new Promise((resolve) => {
    const [cmd, ...args] = Array.isArray(action.command) ? action.command : [];
    if (!cmd) return resolve({ ok: false, output: 'action has no command configured' });
    const p = spawn(cmd, args, { cwd: cfg.projectDir, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let output = '';
    const add = (d) => { output = (output + d).slice(-4000); };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    const timer = setTimeout(() => p.kill('SIGTERM'), COMMAND_TIMEOUT_MS);
    p.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, output: err.message }); });
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, output: output.trim() });
    });
    p.stdin.end(JSON.stringify(payload));
  });
}
