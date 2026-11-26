#!/usr/bin/env node
// Stdio MCP proxy in front of a Playwright MCP server. It applies the site rules from lib/guard.mjs:
// sticky sites go to their own browser profile, page loads are paced and capped per site.
//
// Usage: node bin/mcp-guard.mjs <rules.json> -- <command> [args...]
// rules.json: { server, sites, other, summaryPath }. The summary is rewritten after every decision,
// because the runner stops this process with a signal when the job ends.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { Guard } from '../lib/guard.mjs';

const sep = process.argv.indexOf('--');
const rulesPath = process.argv[2];
if (!rulesPath || sep < 0 || !process.argv[sep + 1]) {
  console.error('usage: mcp-guard.mjs <rules.json> -- <command> [args...]');
  process.exit(2);
}
const rules = JSON.parse(readFileSync(rulesPath, 'utf8'));
const guard = new Guard(rules);
const [command, ...args] = process.argv.slice(sep + 1);
const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });

const pendingCalls = new Map(); // request id -> tool name (to read the page URL from its result)

function saveSummary() {
  if (!rules.summaryPath) return;
  try {
    const tmp = `${rules.summaryPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ server: rules.server, sites: guard.summary() }));
    renameSync(tmp, rules.summaryPath);
  } catch {}
}

const writeClient = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

// Client -> server, one message at a time so a paced call also holds back the ones after it.
let queue = Promise.resolve();
lines(process.stdin, (line) => {
  queue = queue.then(() => handleClient(line)).catch((err) => console.error(`mcp-guard: ${err.message}`));
});
process.stdin.on('end', () => queue.then(() => child.stdin.end()));

async function handleClient(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    child.stdin.write(line + '\n');
    return;
  }
  if (msg.method === 'tools/call' && msg.id != null) {
    const name = msg.params?.name;
    const decision = guard.before(name, msg.params?.arguments || {});
    if (decision.block) {
      saveSummary();
      writeClient({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: decision.block }], isError: true } });
      return;
    }
    if (decision.waitMs) await new Promise((r) => setTimeout(r, decision.waitMs));
    if (decision.key) saveSummary();
    pendingCalls.set(msg.id, name);
  }
  child.stdin.write(JSON.stringify(msg) + '\n');
}

// Server -> client: passed through unchanged; tool results tell us which page the browser is on.
lines(child.stdout, (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.id != null && pendingCalls.has(msg.id)) {
      pendingCalls.delete(msg.id);
      guard.after((msg.result?.content || []).map((c) => c.text || '').join('\n'));
    }
  } catch {}
  process.stdout.write(line + '\n');
});

child.on('exit', (code, signal) => {
  saveSummary();
  process.exit(code ?? (signal ? 1 : 0));
});
child.on('error', (err) => {
  console.error(`mcp-guard: could not start ${command}: ${err.message}`);
  process.exit(1);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));

function lines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
  });
}
