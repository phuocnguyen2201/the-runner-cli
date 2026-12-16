# claude-runner-ui

A small web UI for running **headless Claude Code jobs** on an always-on Linux box, such as a Raspberry Pi. It is meant to be reached over **Tailscale**.

- Type a request ("run the daily job", "only check source X") and press Start. The job runs on the server, so you can close the browser.
- Watch a live log while it runs. Cancel it if needed.
- A **Rules** page lets you edit the prompt and rule files (allowlisted in config) without starting a job. Each save keeps the previous version, and a save is refused if the file changed on disk since you opened it.
- **Item actions:** when a run lists individual results (e.g. jobs found), each one gets buttons from your config. A button can run a command (with an optional note dialog) or start a follow-up Claude job for that item, such as "evaluate this one". Follow-up jobs queue behind the running job, and their result opens in a large dialog.
- Every run is kept in a **history**: date, request, trigger (web/cron/cli), status, duration and cost. It also lists the **platforms and keywords** Claude used, from `meta.json`.
- Each finished run is **emailed** through any sendmail-compatible command, e.g. `msmtp`.
- Cron jobs use the same runner, so scheduled runs show up in the same history.

It has no npm dependencies: plain Node ≥ 20 and one HTML page.

```
server.mjs            web server + JSON API
lib/browsers.mjs      browser profiles + site rules → Playwright MCP config per run
lib/browser-installs.mjs  Playwright release list, install / remove browser builds
lib/guard.mjs, bin/mcp-guard.mjs  per-site routing, pacing and page caps (MCP proxy)
bin/run-job.mjs       runs one job: claude -p → runs/<id>/ → email
lib/config.mjs        shared config / run-folder helpers
public/index.html     the UI
functions/            Cloudflare Pages proxy (optional, see below)
systemd/              user service unit
examples/crontab.txt  scheduled runs
```

## How a job works

1. The runner builds a prompt from three parts:
   - your `promptFile`;
   - the request typed in the UI;
   - a **runner contract** that tells Claude it is unattended (it must never ask questions) and where to write its output.
2. It runs `claude -p` in `projectDir` with `--output-format stream-json`, an `--allowedTools` allowlist, and an optional `--mcp-config`.
3. Claude writes two files:
   - `result.md`: the human-readable result (shown in the UI and emailed);
   - `meta.json` (optional), which feeds the platforms/keywords columns:
     ```json
     {"summary": "3 new items",
      "badge": "optional short verdict, e.g. 4.2/5",
      "items": [{"title": "…", "url": "https://…", "company": "…", "location": "…"}],
      "sources": [{"platform": "Site A", "keywords": ["foo", "bar"], "location": "Finland",
                   "status": "ok", "found": 12, "kept": 3, "note": ""}]}
     ```
4. Everything for a run is kept in `runs/<YYYYMMDD-HHMMSS>/`: `status.json`, `request.txt`, `claude.log`, `events.jsonl`, `result.md` and `meta.json`.

Only one job runs at a time; a lock is held in `runs/.lock`.

## Install (Raspberry Pi OS 64-bit / Debian / Ubuntu)

```bash
# 1. Node 20+
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs git msmtp msmtp-mta

# 2. Claude Code CLI + auth
curl -fsSL https://claude.ai/install.sh | bash
claude            # then /login. Or run `claude setup-token` on another machine
                  # and put CLAUDE_CODE_OAUTH_TOKEN=... in an env file (see envFile)

# 3. Tailscale (skip if already set up)
curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up

# 4. This repo
git clone <your-repo-url> ~/claude-runner-ui
cd ~/claude-runner-ui
cp config.example.json config.json && nano config.json
```

### Email (msmtp + Gmail app password)

Create `~/.msmtprc` and run `chmod 600 ~/.msmtprc`:

```
defaults
auth on
tls on
tls_trust_file /etc/ssl/certs/ca-certificates.crt
logfile ~/.msmtp.log

account gmail
host smtp.gmail.com
port 587
from you@gmail.com
user you@gmail.com
passwordeval "cat ~/.config/msmtp/gmail-app-password"

account default : gmail
```

Test it with:
```bash
printf "Subject: test\n\nhi" | msmtp you@gmail.com
```

## Configuration (`config.json`)

| Key | Meaning |
|-----|---------|
| `host` | `"auto"` uses the Tailscale IPv4 (`tailscale ip -4`). It can be a specific IP, or `127.0.0.1` for local testing. **`0.0.0.0` is refused.** |
| `port` | Default `8787`. |
| `projectDir` | Folder Claude runs in. Its `CLAUDE.md`, skills and settings apply. |
| `promptFile` | Base prompt for every job. The request typed in the UI is appended to it. |
| `editableFiles` | Files that can be edited on the **Rules** page: a list of `{ "label", "path", "group" }` (or plain paths). Each `group` becomes its own tab; the default group is "Rules". `.yml`/`.yaml` saves with tab indentation are refused, and `.json` saves must parse. Relative paths resolve from `projectDir`. If you leave it out, only `promptFile` is editable. |
| `mcpConfig` | Optional MCP config file passed to `--mcp-config`. Use headless browsers on a server, e.g. `@playwright/mcp --headless`. |
| `allowedTools` | Comma-separated tool allowlist for `--allowedTools`, e.g. `Read,Write,Edit,Glob,Grep,Bash(node *),mcp__playwright__*`. |
| `model` | Optional `--model` override. |
| `timeout` | Kill the job after this long: `90m`, `2h`, `300s`. |
| `envFile` | Optional `KEY=VALUE` file loaded before running Claude, e.g. `CLAUDE_CODE_OAUTH_TOKEN`. |
| `runsDir` | Where run history is stored. Default `./runs`. |
| `usersDir` | Where accounts, sessions and each user's project copy are stored. Default `./users`. |
| `browsersDir` | Browser profiles (`browsers.json`) and their saved cookies. Default `./browsers`. See [Browsers](#browsers). |
| `browsers.mcpServer` | Name of the Playwright server in `mcpConfig` when it can't be found by its `@playwright/mcp` package. |
| `userTemplateDir` | Folder copied to `users/<name>/project/` when a user is added. See [Accounts](#accounts). |
| `mail` | `{ "from", "command" }`, plus `"to"`, which becomes the admin's email when the admin is created. The command reads a full message on stdin (`msmtp -t`). Each run is emailed to the owner's address from their Account page. Set it to `null` to disable email. Cancelled runs are not emailed. |
| `presets` | Starting request chips. After the first edit in the UI they live in `runs/presets.json` (the admin's) or `users/<name>/presets.json`. See [Presets](#presets). |
| `items.label` | Heading for the per-item list on a run page (e.g. `"Jobs found"`). |
| `itemActions` | Buttons shown on each item. See [Item actions](#item-actions). |
| `tracker.label` | Name of the tab that lists applied/evaluated items. Default `"Tracker"`. See [Tracker](#tracker). |
| `tracker.applicationsFile`, `tracker.scanHistoryFile`, `tracker.reportsDir` | career-ops files the Tracker reads (relative to `projectDir`). Defaults: `data/applications.md`, `data/scan-history.tsv`, `reports`. `null` turns one off. |
| `pasteAction` | Optional second button on the New job card for long pasted text, e.g. a job description. See [Pasted text](#pasted-text). |

Relative paths are resolved from the repo folder. Set `RUNNER_CONFIG=/path/to/config.json` to use a different config file.

## Browsers

The admin's **Browsers** tab controls which real browser the Playwright MCP server starts for a job, so sites see an ordinary user instead of a headless bot. Profiles are shared by every user. The default (★) is used unless a job picks another one on the New job card. Cron and item-action jobs use the default.

- **Real versions only.** A profile points at an installed browser binary. The user agent is built from that binary's real version, with only "Headless" removed, so it agrees with the `sec-ch-ua` Client Hints, the JS engine and the TLS fingerprint. A custom UA is allowed, but you get a warning when it claims another OS or version.
- **Upgrade or downgrade** by installing another build next to the current one and pointing the profile at it. Each Playwright release ships one browser version, e.g. `npx playwright@1.50 install chromium`. Then press **Rescan**. On a Raspberry Pi (arm64) there are no Google Chrome or Edge builds: use Playwright's Chromium/Firefox or `sudo apt install chromium`. Firefox only works with the Playwright version that installed it.
- **Looks like one person:** a locale and timezone that match the server's IP, a common screen size with a realistic viewport, cookies and history kept between runs (`browsersDir/<id>/profile/`), and `navigator.webdriver` hidden.
- **Install a version** lists the last 24 Playwright releases with the Chromium and Firefox version each one ships (from the npm registry and jsDelivr, cached for 12 h in `browsersDir/releases.json`). Install runs `npx playwright@<version> install <engine>` in the background, with a live log, a Cancel button and a 20-minute timeout. A profile's ⋯ menu offers **Upgrade/Downgrade to** every other installed build of the same engine. A downgrade offers to clear the saved cookies, because a newer profile may not open in an older browser. **Remove** deletes an unused build from the Playwright cache. If a Linux install fails on missing libraries, run `sudo npx playwright@<version> install-deps <engine>`.
- **Sites** give a domain (subdomains included) its own **sticky** profile, which is used for that site in every run, plus **pacing** (seconds between page loads, with up to 50% random extra) and a **cap** on page loads per run. "All other sites" sets the same limits for each other domain.
- **Test** starts the profile through your own `mcpConfig` server. It opens a local page and shows what a website sees: request headers in order, the user agent, Client Hints, webdriver, timezone and screen, each checked against the profile.

Site rules are enforced, not just requested in the prompt. Each Playwright server runs behind `bin/mcp-guard.mjs`, a small stdio MCP proxy. It refuses to open a sticky site in the wrong browser, holds page loads back until the gap has passed, adds a short pause to clicks and typing on paced sites, and answers "page limit reached" once the cap is hit. Each sticky profile gets its own server, `<server>_<profile id>` (e.g. `mcp__playwright_linkedin__*`). Its tools are added to `--allowedTools` next to your Playwright entries, and the prompt tells Claude which server belongs to which site. Per-site counts (page loads, time waited, blocked calls) appear in the run's log and on the run page. Navigation started from inside page scripts (`browser_evaluate`) is paced but cannot be routed.

For each run, the runner writes `runs/<id>/playwright.json` (the `@playwright/mcp --config` file) and `runs/<id>/mcp.json`, a copy of `mcpConfig` whose Playwright server gets `--config` instead of flags like `--headless`, `--browser` or `--user-agent`. The run page shows which browser was used. Without profiles, or without a Playwright server in `mcpConfig`, jobs run exactly as before.

## Accounts

Everyone logs in with a name and password. People can create their own account with **Create one** on the login page, and the admin can also add users. Set `"signup": false` in `config.json` to close sign-up.

**The first account becomes the admin**: on an install with no accounts, the first one created (by sign-up or the CLI) is the admin and owns all existing runs. To be sure it's you, create it from the shell before you share the URL:

```bash
node bin/user.mjs add phuoc --admin            # once; asks for a password, takes mail.to as the email
node bin/user.mjs passwd <name>                # reset a password
node bin/user.mjs list
```

- **Admin**: works in `projectDir`, owns every run that has no `user` field (all runs from before accounts existed) and sees every user's runs. The admin adds users on the **Account** page (or `node bin/user.mjs add <name> --email …`).
- **Other users** each get a copy of `userTemplateDir` at `users/<name>/project/`. Their jobs run in that folder, so their profile, CV, rules, portals, prompt, `CLAUDE.md` and data are all separate. `promptFile` and `editableFiles` paths inside `projectDir` point at the same file in the user's copy. Item state is kept in `users/<name>/items.json`.
  - Make the template a clean copy of your project with blank or sample files. A fresh clone of the upstream project works.
- Everyone sets the email their results go to on the **Account** page. Leave it empty to get no email.
- One Claude job runs at a time for everyone. A user's job waits (first in, first out) while someone else's runs.

## Item actions

When Claude lists `items` in `meta.json`, the run page shows them with one button per entry in `itemActions`:

```json
"items": { "label": "Jobs found" },
"itemActions": [
  { "id": "applied", "type": "command", "label": "Applied", "doneLabel": "Applied ✓", "askNote": true,
    "command": ["node", "scripts/mark-applied.mjs"] },
  { "id": "evaluate", "type": "job", "label": "Evaluate", "runningLabel": "Evaluating…", "doneLabel": "Evaluated",
    "promptFile": "prompts/evaluate.md", "request": "Evaluate: {title} at {company}. URL: {url}" }
]
```

- **`command`** runs the program in `projectDir`, with no shell and a 60-second limit.
  - It receives `{"item": {...}, "note": "...", "date": "YYYY-MM-DD", "action": "<id>"}` as JSON on stdin.
  - Exit code 0 marks the item done. Anything else shows the output as an error and offers a retry.
  - With `askNote`, a dialog asks for a date and a note first.
- **`job`** starts a normal runner job: the same history, log and email, with trigger `action:<id>`.
  - `request` is filled from the item's fields (`{title}`, `{url}`, …), and `promptFile` (relative to `projectDir`) replaces the default prompt.
  - These jobs **queue**. If another job is running they wait, first in first out, and start automatically.
  - The button shows Queued…, then the `runningLabel`, then the `doneLabel` plus the job's `badge`. Clicking it after it's done opens the result in a large dialog.
- Item data always comes from the run's `meta.json` on the server; the browser only sends the item's position in the list.
- Item state is kept in `runs/items.json`, keyed by the item's URL. A job found again in a later run keeps its Applied/Evaluated state.

## Tracker

The **Tracker** tab lists every item you have acted on across all runs: items where a `command` action succeeded (e.g. Applied), items with a linked `job` (e.g. Evaluated), and evaluations of pasted text.

It also reads a career-ops-style tracker in `projectDir` (read-only; the runner never writes these files):

- **`data/applications.md`**: every table row becomes a Tracker row, merged with the matching runner item when the URL (from the Notes, e.g. `Source: …`) or company + role match. Status `Applied`/`Responded`/`Interview`/`Offer`/`Rejected` marks it applied (date from "Applied YYYY-MM-DD" in the notes, else the Date column); a score or report marks it evaluated, and its button opens the linked report. `Rejected`, `Discarded`, `SKIP`, `Responded`, `Interview` and `Offer` show in the Outcome column. Ghosted/Rejected set in the UI take precedence.
- **`data/scan-history.tsv`**: `first_seen` gives the Scanned date (matched by URL, else company + title).
- Rows are re-read on every load, so a row added by hand appears after **Refresh**.

- Columns: title, company, the date the item was first scanned, and one column per item action (with the applied date and note, or the evaluation badge).
- Filters: company, job title, description (matches item fields, notes, and the first part of the evaluation result or pasted text), status (has/hasn't each action), scanned date range, and date range of the first `command` action.
- Sort by any column (click its header, or use *Sort by*). Empty values always sort last. Filters and sort are remembered in the browser.
- Action buttons work here too, so you can mark an evaluated job as applied without going back to its run.
- The **Details** button on each row opens it as an accordion with the item's history and dates: Scanned → Applied → Evaluated → Ghosted/Rejected → Revised.
- The **⋯** button on each row has:
  - **Ghosted** / **Rejected**: records the date and an optional note (pick it again to change the date). *Clear ghosted/rejected* removes it.
  - **Revise…**: the company came back (e.g. they couldn't find the right candidate). Adds a dated event; there can be several, and each can be removed in Details.
- The Outcome column shows the current stage. A revision dated on or after the ghosted/rejected date re-opens the item (shown as *Revised*); ghosted/rejected items are dimmed and always listed after the others, whatever the sort. The Status filter and *Outcome date* sort use this stage.
- Stored in `runs/items.json` as `_status` and `_revisions`.
- **⋯ → Mark not applied** undoes the first `command` action (e.g. Applied), so the job goes back to Scan history. It does not undo what the command itself did, and a job marked applied in `data/applications.md` must be changed there.

### Scan history

The **Scan history** tab lists every item found in your runs that is not applied yet (one row per job, even when it was posted on several platforms), with the same filters and sort as the Tracker (remembered separately). Press **Applied** on a row and it moves to the Tracker. Rows that are only in `data/scan-history.tsv` are not listed, because they have no run to act from.

**Possible duplicates** (a tab next to *Jobs*, shown when there are any) pairs rows whose company and job title are both at least 70% alike but not the same, e.g. a company that renamed itself between two scans. Each pair is shown side by side, older scan on the left. **Merge…** lets you pick which company, title and description to keep; both rows then show only those and fold into one job. **Not the same job** hides the pair for good. Stored in `runs/items.json` as `_edit` and `_distinct`.

## Presets

The request chips under **New job** are edited in the UI. Each chip has a **⋯** menu (*Update*, *Insert new after*, *Delete*), and **+ Preset** adds one at the end. A preset has two fields:

- **Preset**: the request text the chip fills in.
- **Search rule** (optional): written into `promptFile` inside a managed block (`<!-- presets:start -->` … `<!-- presets:end -->`, heading "Preset rules"). Claude follows it when the request is that preset. Every save keeps the previous prompt in the Rules page's version history. Don't edit inside the block by hand; it is rewritten on every preset change.

Presets are stored in `runs/presets.json`. The first time, they are seeded from `presets` in `config.json`; after that, the config value is ignored. Cron runs without a request use the first preset.

## Pasted text

`pasteAction` adds a button next to **Start** that runs a job on whatever is pasted into the request box, instead of using it as the request:

```json
"pasteAction": { "label": "Evaluate this JD", "promptFile": "prompts/evaluate.md",
                 "request": "Evaluate the pasted job description" }
```

- The text (up to 50,000 characters) is saved to `runs/<id>/input.md` and added to the prompt under `## PASTED INPUT`.
- `promptFile` (relative to `projectDir`) replaces the default prompt, and `request` is the short request shown in the history. The trigger is `paste`.
- Like **Start**, it is refused while another job is running. The run page shows the pasted text in a collapsed **Input** card.

## Run it as a service

```bash
mkdir -p ~/.config/systemd/user
cp systemd/claude-runner-ui.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now claude-runner-ui
loginctl enable-linger $USER          # keep it running while logged out / after reboot
journalctl --user -u claude-runner-ui -f
```

Open `http://<tailscale-ip>:8787` from any device on your tailnet.

**Optional HTTPS** with a nice name:
```bash
sudo tailscale serve --bg 8787
```
After that the UI is at `https://<machine>.<tailnet>.ts.net`.

## Hosting the UI on Cloudflare Pages (optional)

Use this to reach the UI without Tailscale. The page is served by Cloudflare Pages; jobs, history and files stay on the Pi.

```
browser ──(Access login)──> Pages: runner.example.com
                              ├─ /        public/index.html
                              └─ /api/*   functions/api/[[path]].js ──(service token)──> runner-api.example.com
                                                                         Cloudflare Tunnel ──> Pi :8787
```

The server has its own login (see [Accounts](#accounts)), but **Cloudflare Access is still the outer gate**: add each user's email to the UI's Allow policy. Do every step below. You need a domain on Cloudflare (`example.com` here).

1. **Tunnel on the Pi** ([install cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)):
   ```bash
   cloudflared tunnel login
   cloudflared tunnel create runner
   cloudflared tunnel route dns runner runner-api.example.com
   ```
   `~/.cloudflared/config.yml`:
   ```yaml
   tunnel: runner
   credentials-file: /home/pi/.cloudflared/<tunnel-id>.json
   ingress:
     - hostname: runner-api.example.com
       service: http://<tailscale-ip>:8787   # the address the server listens on (see "host")
     - service: http_status:404
   ```
   Then `sudo cloudflared --config ~/.cloudflared/config.yml service install`. The server keeps listening on Tailscale only, so the tailnet URL still works.

2. **Access** (Zero Trust dashboard):
   - *Access → Service Auth → Create service token.* Copy the Client ID and Secret.
   - *Applications → Add → Self-hosted* for `runner-api.example.com`, one policy with action **Service Auth** that includes that token. Nothing else.
   - *Applications → Add → Self-hosted* for the UI: `runner.example.com` **and** `<project>.pages.dev`, policy **Allow** with your email.

3. **Pages project** (*Workers & Pages → Create → Pages → connect this repo*):
   - Build command: none. Build output directory: `public`. Root directory: `/` (so `functions/` is deployed).
   - Environment variables (as secrets): `API_ORIGIN=https://runner-api.example.com`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`.
   - *Custom domains → add* `runner.example.com`.

Check it:
```bash
curl -i https://runner-api.example.com/api/config          # 302/403: no token, no entry
curl -i https://<project>.pages.dev/api/runs                # Access login redirect, never JSON
```
Then open `https://runner.example.com` in a private window: log in, start a short job, and check it shows up in `runs/` on the Pi.

Notes:
- **Protect `<project>.pages.dev` too.** If Access covers only the custom domain, `pages.dev/api/*` forwards anyone to the Pi with the service token attached. Also turn on Access for preview deployments (*Pages → Settings → General*).
- Cloudflare ends proxied requests after about 100 seconds. A `command` item action that takes longer still finishes on the Pi, but the UI shows an error.
- Changes to `public/index.html` reach the Cloudflare URL only after Pages redeploys (a git push).
- To test the proxy locally: put the three variables in `.dev.vars` and run `npx wrangler pages dev public`.

## Scheduled runs (cron)

```bash
crontab -e
```
Use the line from `examples/crontab.txt`:
```cron
0 7 * * 1,3,5  /usr/bin/env node $HOME/claude-runner-ui/bin/run-job.mjs auto "run the daily job" cron >> $HOME/claude-runner-ui/runs/cron.log 2>&1
```

This runs as the admin. To schedule a job for another user, add their name after `cron`, e.g. `… "run the daily job" cron bob >> …`.

Manual run from a shell:
```bash
node bin/run-job.mjs auto "your request" cli [user]
```

## Security notes

- The server only listens on the Tailscale interface by default. Anyone on your tailnet can start jobs, so use Tailscale ACLs if you share the tailnet.
- Every API call except login needs a session token (sent as the `X-Runner-Token` header, valid 30 days). Passwords are stored as scrypt hashes in `users/users.json`. Users only see their own runs and files; the admin sees all runs. There is no login rate limit, so keep Access/Tailscale in front.
- With the Cloudflare Pages setup, Cloudflare Access stays the outer gate. Keep the API hostname on a Service Auth policy and cover every UI hostname (including `pages.dev`) with an Allow policy.
- Requests are passed to the runner as a single argument and never go through a shell. They are capped at 500 characters.
- Claude can only use the tools in `allowedTools`. Keep the list as narrow as your job allows.
- The Rules page can only open files listed in `editableFiles`. Files are addressed by their position in that list, never by a path sent from the browser. The last 20 versions of each file are kept in `runs/.versions/`.
- Result Markdown is sanitized (DOMPurify) before it is shown.
- The UI loads `marked` and `DOMPurify` from cdnjs. If they can't load, the result is shown as plain text.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `host is "auto" but no Tailscale IPv4 was found` | Run `tailscale up`, or set `host` explicitly. |
| Run fails with "Not logged in" | Log in with `claude` → `/login` as the same user, or set the token in `envFile`. |
| `claude: command not found` in cron | The runner adds `~/.local/bin`, `~/.npm-global/bin` and `/usr/local/bin` to PATH. If `claude` lives somewhere else, set PATH in the crontab. |
| Run shows `failed: runner process stopped unexpectedly` | The machine rebooted or the runner crashed mid-run. Check `runs/<id>/claude.log`. |
| No email | Check `~/.msmtp.log` and the end of `runs/<id>/claude.log`. |

## License

MIT
