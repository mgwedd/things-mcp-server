# things-mcp-server

This project is WIP and not ready for use. 

A local MCP server that exposes [Things 3](https://culturedcode.com/things/) as agent tools. Designed for personal use by a security-focused folks: token in Keychain, audit log of every call, capture vs. reorganize split as a policy primitive.

**Status:** v0.1.0 — alpha, single user, build-from-source.

## Architecture

### Today

```
Cowork / Claude Desktop
     │ stdio
     ▼
things-mcp-server (Node, this repo)
     ├── capture tools    → things:///add, add-project, json (create)        (no token)
     ├── reorganize tools → things:///update, update-project, json (update)  (token from Keychain)
     ├── read tools       → osascript against Things3                        (no token)
     └── audit log         SQLite at ~/Library/Application Support/things-mcp/audit.db
                          (plaintext schema; args/error AES-256-GCM encrypted)
```

Three trust tiers:

- **Capture** is wide open. Worst case of a runaway agent: noise in Inbox.
- **Reorganize** loads the Things URL auth-token from macOS Keychain on first use. Audit-logged.
- **Read** uses Apple's published AppleScript dictionary. macOS Automation permission prompts on first use.

### Future (the larger Pepper Potts system)

This MCP is one of three planned surfaces. The full system places a **broker** between Claude and the per-surface MCPs, with policy + content-gate + cross-MCP taint propagation. Bodies of E2E-encrypted content (email, calendar events) never reach Claude — they route to a local model. Claude only sees metadata: sender, subject, timestamps, IDs.

```
       ┌────────────────────────────────────────────────────────────┐
       │  Claude  (Cowork desktop · Claude Desktop · Claude iOS)    │
       └────────────────────────────┬───────────────────────────────┘
                                    │
                          today: stdio (local)
                          future: HTTPS via Tailscale → broker
                                    │
                                    ▼
       ┌────────────────────────────────────────────────────────────┐
       │  broker  (FUTURE — not in this repo)                       │
       │                                                            │
       │   • per-tool policy (allow / prompt / deny / dry-run)      │
       │   • cross-MCP taint propagation                            │
       │     (email body marks downstream tool calls untrusted)     │
       │   • content gate                                           │
       │     metadata → Claude (cloud) │ bodies → local model only  │
       │   • encrypted audit log (one row per tool call, end-to-end)│
       └─┬─────────────────┬──────────────────┬─────────────────────┘
         │                 │                  │
   ┌─────▼─────────┐  ┌────▼──────────┐  ┌────▼──────────┐
   │ things-mcp    │  │ proton-mail-  │  │ proton-cal-   │
   │ (THIS REPO)   │  │ mcp (FUTURE)  │  │ mcp (FUTURE)  │
   │               │  │               │  │               │
   │ URL scheme +  │  │ IMAP + SMTP   │  │ CalDAV        │
   │ AppleScript   │  │ on 127.0.0.1  │  │ (Proton)      │
   └─────┬─────────┘  └──────┬────────┘  └──────┬────────┘
         │                   │                  │
   ┌─────▼─────────┐   ┌─────▼─────────┐  ┌─────▼─────────┐
   │  Things 3     │   │ Proton Bridge │  │ Proton CalDAV │
   │ (Mac local;   │   │ (local; E2E   │  │  endpoint     │
   │  Things Cloud │   │  decrypts in  │  │               │
   │  syncs to iOS │   │  memory)      │  │               │
   │  + Mac + Watch│   └──────┬────────┘  └──────┬────────┘
   │  + Vision Pro)│          │                  │
   └───────────────┘   ┌──────▼──────────────────▼──────────┐
                       │   Proton servers (E2E encrypted)   │
                       └────────────────────────────────────┘

                       ┌──────────────────────────────────────┐
                       │  local model  (Ollama or similar)    │
                       │  Llama 3.3 70B / Qwen 2.5 72B / etc. │
                       │                                      │
                       │  Receives email/calendar BODIES via  │
                       │  the broker's content gate. Bodies   │
                       │  never leave your Mac.               │
                       └──────────────────────────────────────┘
```

What each addition unlocks:

- **proton-mail-mcp** — Pepper can triage your Inbox, surface what needs action, draft replies for your approval. Bodies stay local (routed to the local model); metadata (sender / subject / when) flows to Claude for reasoning.
- **proton-cal-mcp** — completes the morning brief. "You've got 2 calendar blocks and 90 minutes of focus time after the 10am" becomes possible.
- **broker** — the policy layer that makes the multi-MCP setup actually trustworthy. Without it, a compromised MCP has full agent privileges; with it, blast radius is bounded per tool and per provenance.
- **Tailscale-exposed MCP** — Claude iOS gets full Pepper parity. Today the agent layer is Mac-bound; with this it follows you to mobile.

### Deployment plan

Two phases. The local-only phase validates that Pepper actually pays off before we add hosting complexity.

**Phase 1 — Local on main Mac.** Stdio transport, this repo as-is. Things3 + things-mcp-server + Cowork all on the same machine. Smoke test, use for a week or two, observe where she actually adds value. Cost: nothing beyond install.

**Phase 2 — Headless camper MBP as the Pepper host.** Migrate the server to a screen-broken MacBook Pro living in the camper. Starlink keeps it always-online; Tailscale gives it a stable network identity regardless of where the camper parks. Pepper follows the camper to Moab, Yellowstone, or the driveway without reconfiguration. Phone reaches her over Tailscale.

```
   Your phone (Claude iOS)              Your laptop (anywhere)
            │                                    │
            └──────────── Tailscale ─────────────┘
                              │
                              ▼
                  ┌───────────────────────────┐
                  │   Camper MBP (headless)   │
                  │                           │
                  │   things-mcp-server       │
                  │     + HTTP transport      │
                  │     + bearer-token auth   │
                  │                           │
                  │   Things 3 (signed into   │
                  │     your Things Cloud,    │
                  │     auto-syncs to main    │
                  │     Mac + iPhone + Watch) │
                  │                           │
                  │   Auto-login, no sleep,   │
                  │   HDMI dummy plug for     │
                  │   clamshell wake          │
                  └───────────┬───────────────┘
                              │
                              ▼
                       Starlink (always on)
```

**The headless gotchas, in order of "will bite you":**

1. **Clamshell-mode wakefulness.** Apple Silicon laptops with lid closed and no external display assume "user wants to sleep." Fix: ~$5 HDMI dummy plug (EDID emulator that fakes an external display), or `caffeinate -dimsu` as a LaunchDaemon. The dummy plug is the cleaner answer.
2. **Sleep prevention beyond clamshell.** `sudo pmset -a sleep 0 disablesleep 1 powernap 0 standby 0 hibernatemode 0`.
3. **FileVault + auto-login tension.** Keep FileVault enabled. `sudo pmset -a autorestart 1` for auto-reboot on power loss. Enable auto-login post-unlock. Accept that hard power loss = one manual unlock when you're next near the camper.
4. **Initial setup with no screen.** Borrow an external display + USB-C dock for ~30 minutes of one-time setup, or use Apple Silicon Mac Sharing Mode via another Mac.
5. **Things3 needs an active user session.** Auto-login handles this.

**Migration steps (Phase 1 → Phase 2):**

1. Get the MBP healthy on an external display (one-time).
2. Install Things 3, sign into Things Cloud (your existing account), confirm sync — todos created on the MBP show up on your phone instantly.
3. Install Node 22, clone the repo, `npm install && npm run build`.
4. Seed Keychain with the Things URL token (the token authorizes any Things3 instance under your iCloud account, so the main Mac and the camper MBP share it).
5. Install Tailscale, tag the node (e.g., `tag:pepper-host`).
6. Apply the gotcha fixes above (auto-login, sleep suppression, autorestart, dummy plug).
7. Close the lid. Disconnect display.
8. Build HTTP transport + bearer auth (tasks #17/#18) targeting the MCP `2026-07-28` spec.
9. Point Claude iOS at the Tailscale endpoint with its bearer token.

After Phase 2, the main Mac becomes just a Things3 client like your phone is. The camper MBP is the agent backend; you talk to Pepper from wherever you happen to be.

## Setup

### 1. Install dependencies

```sh
make install test build
```

If `npm install` fails on a native module, check that Xcode Command Line Tools is up to date (`xcode-select --install`). The only native dep is `better-sqlite3`, which ships prebuilts for Node 22 on macOS arm64 + x64.

### 2. Store your Things URL token in Keychain

In Things, go to *Settings → General → Enable Things URLs → Manage* and copy the token. Then in Terminal:

```sh
security add-generic-password -s "com.thingsmcp" -a "auth-token" -U -w
# -w with no value prompts interactively — the token is never in your shell history
# Paste the token, press Enter
```

Verify (this will prompt for Keychain access the first time):

```sh
security find-generic-password -s "com.thingsmcp" -a "auth-token" -w
```

The first time the MCP reads the token, macOS will ask whether to allow access. Click **Always Allow** to whitelist the node binary for this Keychain item.

### 3. Register with Cowork / Claude Desktop

Add to your MCP config:

```json
{
  "mcpServers": {
    "things": {
      "command": "node",
      "args": ["/Users/<you>/dev/things-mcp-server/dist/index.js"]
    }
  }
}
```

Restart Cowork / Claude Desktop. The tools should appear under `things` in `/mcp`.

### 4. Grant Automation permission

The first time a read tool runs, macOS will ask whether to allow this process to control Things. Grant it. You can later review/revoke in *System Settings → Privacy & Security → Automation*.

### 5. Optional: remote access from Claude (Linux relay)

This lets Claude (web, phone or desktop) use Things as a custom connector. The internet-facing part runs on a Linux host. The Mac dials out to it over Tailscale and opens no port. See D-015 in `DECISIONS.md` and "Remote access" in `SECURITY.md`.

**On the Linux host** (Tailscale installed and up, a DNS name pointing at it, Caddy installed):

```sh
git clone https://github.com/mgwedd/things-mcp-server /opt/things-mcp-server
cd /opt/things-mcp-server && npm ci && npm run build
sudo install -d -m 0700 /etc/things-relay
node dist/relay/cli.js hash-passphrase | sudo tee /etc/things-relay/owner-passphrase-hash >/dev/null
sudo chmod 0600 /etc/things-relay/owner-passphrase-hash
```

Install `deploy/Caddyfile` with your hostname. Install `deploy/things-relay.service` with your hostname and the host's tailnet address (`tailscale ip -4`) in `THINGS_RELAY_AGENT_LISTEN`. Do not start it yet.

**On the Mac:**

```sh
npm run build
node dist/scripts/relay-token.js     # stores the token in Keychain, prints only its SHA-256
```

Put the printed hash in `/etc/things-relay/agent-token-hash` on the relay (mode 0600). Then start the relay with `sudo systemctl enable --now things-relay`.

Install the LaunchAgent from a built checkout, under Node 22 (it pins the node you run it with): `make agent-install RELAY_URL=http://<relay-tailnet-ip>:8788`. It renders `deploy/com.thingsmcp.relay.plist`, starts at login and restarts on exit. `make agent-logs` tails the log and `make agent-uninstall` removes it. The first run asks for Keychain access to `relay-agent-token`: choose Always Allow.

**In Claude:** add a custom connector with the URL `https://<your-relay-host>/mcp`. Claude opens the relay's consent page. Enter the passphrase and choose Allow.

Tailscale ACLs are worth adding: only the Mac's node may reach the relay on its agent port. Nothing needs Tailscale Funnel.

### 6. Optional: remote access with only your Mac (Tailscale Funnel)

The same relay can run on the Mac itself, so you need no Linux host. It runs in a locked-down container inside a small Linux VM from [Colima](https://github.com/abiosoft/colima): not as root, read-only, with every capability dropped, no access to your files, Keychain or Things, and its ports open on `127.0.0.1` only. Tailscale Funnel gives it a public HTTPS address and ends TLS on the Mac, so no other company sees your traffic. See D-016 in `DECISIONS.md` and the Mac-only variant in `SECURITY.md`.

#### 6a. Tailscale: CLI, sign-in, HTTPS and Funnel

These steps follow Tailscale's own docs, linked on each step; check them there if anything looks different on your Mac.

1. **Install Tailscale and its CLI.** Tailscale recommends the Standalone app ([macOS variants](https://tailscale.com/docs/concepts/macos-variants)). In the app, open Settings, find CLI integration, choose "Show me how", then "Install Now" and enter your admin password; that puts `tailscale` in `/usr/local/bin` ([Tailscale CLI on macOS](https://tailscale.com/kb/1080/cli?tab=macos)). With the App Store app, call `/Applications/Tailscale.app/Contents/MacOS/Tailscale` instead; the installer finds it there and sets `TAILSCALE_BE_CLI=1` so the app acts as the CLI rather than opening its window (same page). Funnel needs Tailscale 1.38.3 or later ([Funnel](https://tailscale.com/docs/features/tailscale-funnel)).
2. **Sign in** from the Tailscale menu bar icon with the account your tailnet uses. Check with:

   ```sh
   tailscale status
   ```

3. **Turn on MagicDNS and HTTPS certificates** for your tailnet: in the admin console's DNS page, turn on MagicDNS, then under HTTPS Certificates choose "Enable HTTPS" ([Enabling HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates)). Your machine names and tailnet name then appear in a public certificate log, so rename the Mac first if its name says more than you want public.
4. **Allow Funnel in your tailnet policy.** Funnel needs the `funnel` node attribute. The simplest way is to let the first `tailscale funnel` command ask: it prints a link, you approve in the browser, and Tailscale adds the attribute for `autogroup:member` and sets up the certificate. To do it by hand, open the admin console's Access controls page and choose "Add Funnel to policy" in its Funnel section, which adds this to the policy file ([Funnel](https://tailscale.com/docs/features/tailscale-funnel)):

   ```json
   "nodeAttrs": [{ "target": ["autogroup:member"], "attr": ["funnel"] }]
   ```

5. **Turn Funnel on for the relay's port**, once the installer below has the relay running. `--bg` keeps it on in the background, across restarts, until you turn it off ([tailscale funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel)). The installer offers to run this for you:

   ```sh
   tailscale funnel --bg 27481
   ```

   That serves `https://<your-mac>.<tailnet>.ts.net` (port 443) from `127.0.0.1:27481`.
6. **Check it:**

   ```sh
   tailscale funnel status
   ```

7. **Turn it off** by adding `off` to the same command with the same flags, or clear all of this Mac's Funnel settings with `reset` (same page):

   ```sh
   tailscale funnel --bg 27481 off
   tailscale funnel reset
   ```

Tailscale's docs disagree with themselves on macOS. The Funnel page says the App Store and Standalone apps can share ports with Funnel and only file sharing needs the open source variant, while the variants page's table lists Funnel only for the open source `tailscaled`. If `tailscale funnel` refuses on your app, the open source variant is the fallback; Tailscale calls it advanced, and it does not set MagicDNS on your Mac for you ([tailscaled on macOS](https://github.com/tailscale/tailscale/wiki/Tailscaled-on-macOS)). Do not run two variants at once: remove the app and restart before switching ([macOS variants](https://tailscale.com/docs/concepts/macos-variants)).

```sh
brew install --formula tailscale
sudo brew services start tailscale
sudo tailscale up
```

#### 6b. The relay

You need [Homebrew](https://brew.sh). The installer offers to install Colima, the Docker CLI and Compose with it (`brew install colima docker docker-compose`) if they are missing.

```sh
cd ~/src/things-mcp-server            # wherever your checkout is
npm ci && npm run build
deploy/macos/install-relay.sh          # asks for a relay passphrase; no sudo needed
```

The installer:

- starts a Colima VM just for the relay, called `things-relay`, with 1 CPU, 512 MiB of memory and 10 GiB of disk (Colima's default is 2, 2 and 100), on Apple's own virtualization on Apple silicon with macOS 13 or later. Colima normally shares your home folder into its VM, writable; this one shares nothing. It leaves your Docker context as it was, and leaves Colima's default VM alone;
- installs a LaunchAgent that starts that VM at login;
- builds the relay image, starts the container, installs `things-mcp` as a LaunchAgent that dials it, and checks that both answer;
- then asks, each time defaulting to no, whether to turn on Funnel and whether to keep the Mac awake on power. If you say yes to Funnel, it prints the connector URL.

In Claude, add a custom connector with the URL `https://<your-mac>.<tailnet>.ts.net/mcp`, enter your passphrase on the relay's page and choose Allow. The first tool call may ask for Keychain access to `relay-agent-token`: choose Always Allow.

By default the relay answers only Claude's servers, by Anthropic's published outbound addresses, except for the sign-in pages your browser opens. If Claude cannot connect and the relay log shows `refused ... not in THINGS_RELAY_ALLOWED_CLIENTS` for Claude's calls, Anthropic's addresses have changed: re-run the installer with `--no-ip-allowlist` and open an issue. The installer prints the log command at the end; it is:

```sh
DOCKER_HOST="$(colima status things-relay --json | sed -n 's/.*"docker_socket": *"\([^"]*\)".*/\1/p')" \
  docker compose -f deploy/macos/compose.yaml logs relay
```

**Always on.** The VM starts at login, the container restarts unless you stop it, and `things-mcp` restarts if it exits. Two things are up to you:

- **Stay logged in.** Things and the Keychain need your user session, and the VM's LaunchAgent stops the VM when you log out.
- **Keep the Mac awake.** Things only answers while the Mac is awake. On power, `sudo pmset -c sleep 0` stops idle sleep and still lets the screen turn off; it is the same as System Settings > Battery > Options > "Prevent automatic sleeping on power adapter when the display is off". On battery the Mac still sleeps as usual, so plug it in for always on. Closing the lid sleeps a MacBook unless an external display is attached. To undo: `sudo pmset -c sleep 10` (or the minutes you had).

**Battery cost off-grid.** An Apple silicon MacBook that is awake with its screen off typically draws a few watts, and the VM and container add a little at idle (the relay itself uses about 30 MB). Over a day that can add up to tens of watt-hours, plus your charger's conversion loss. These are estimates, not measurements of your setup: check your battery monitor's draw with the Mac asleep and then awake with the screen off before you leave it on. If the cost is too high, leave sleep as it is and accept that Claude reaches Things only while the Mac is awake.

The host ports are 27481 (public, for Funnel) and 23917 (agent link), on `127.0.0.1` only. If either is taken, set `RELAY_PUBLIC_PORT` or `RELAY_AGENT_PORT` before running the installer and the uninstaller. To turn public access off: `tailscale funnel --bg 27481 off`. To stop the relay and its VM: `deploy/macos/uninstall-relay.sh`. To remove everything, the VM included: `deploy/macos/uninstall-relay.sh --purge`.

The compose file also works with other Docker-compatible runtimes, such as OrbStack, if you run it yourself; the installer sets up Colima only.

## Tools

**Capture (no token):**

| Tool | Description |
|---|---|
| `add_todo` | Create a to-do anywhere (Inbox by default) |
| `add_project` | Create a project in an Area, optionally with initial to-dos |
| `bulk_create` | JSON-based bulk create (projects, headings, to-dos, checklists) |

**Reorganize (token from Keychain):**

| Tool | Description |
|---|---|
| `update_todo` | Update an existing to-do by ID |
| `update_project` | Update an existing project by ID |
| `complete_todo` | Mark a to-do complete |
| `reschedule` | Change the `when` of a to-do |
| `bulk_reorganize` | JSON-based bulk update |
| `clone_project` | Duplicate a template Project (with headings + child todos) and rename/relocate |

**Read (no token):**

| Tool | Description |
|---|---|
| `list_todos` | Read from any list. `from`: inbox/today/anytime/upcoming/someday/logbook/area/tag/project (with `name` or `id` as needed) |
| `find_todos` | Substring search across to-do name + notes |
| `get_project` | Full project detail including notes body (for rental info pads, big-initiative context) |
| `list_by_deadline_window` | To-dos due within N days, sorted ascending |
| `list_areas` | All Area names + IDs |
| `list_tags` | All tag names |
| `snapshot` | Areas + Tags + Projects in one call, with 60s in-memory TTL cache |

**Navigate (no token):**

| Tool | Description |
|---|---|
| `show` | Navigate the Things UI to an item, list, or query |
| `search` | Invoke the Things search UI |

To-do reads include `activationDate` as `yyyy-mm-ddTHH:MM` when a reminder time is set, plain `yyyy-mm-dd` otherwise — so the agent can distinguish "scheduled for today" from "reminder at 2pm today."

## Policy

Defaults live in `config/policy.default.yaml`. Override per-tool at `~/Library/Application Support/things-mcp/policy.yaml`:

```yaml
tools:
  bulk_reorganize:
    decision: dry-run     # never actually fires URLs; returns what would happen
  update_todo:
    rate_limit: 30/hour
```

Decisions: `allow`, `dry-run`, `deny`. (No `prompt` — the chat client handles tool approval UI.)

Reload without restarting:

```sh
kill -HUP $(pgrep -f things-mcp-server)
```

## Audit log

Every tool call writes a row to `~/Library/Application Support/things-mcp/audit.db`. The DB uses plain `better-sqlite3`, with **field-level AES-256-GCM encryption** on the sensitive columns (`args_redacted`, `error`). The 256-bit key is auto-generated on first run and stored in macOS Keychain (service `com.thingsmcp`, account `audit-key`).

What's visible to anyone with file read access (low sensitivity):
- `id`, `ts`, `tool`, `outcome`, `duration_ms`, `policy_decision`

What's ciphertext (Keychain key required to read):
- `args_redacted`, `error`

### Aggregate queries (no key needed)

```sh
sqlite3 ~/Library/Application\ Support/things-mcp/audit.db \
  'SELECT tool, COUNT(*), AVG(duration_ms) FROM audit_log GROUP BY tool;'

sqlite3 ~/Library/Application\ Support/things-mcp/audit.db \
  "SELECT tool, outcome, COUNT(*) FROM audit_log WHERE ts >= '2026-05-01' GROUP BY tool, outcome;"
```

### Decrypted view

After `npm run build`, link the bin:

```sh
npm link    # optional — puts `things-audit` on PATH
```

Then:

```sh
things-audit                              # last 20 rows, pretty
things-audit --tail 100
things-audit --tool add_todo --tail 50
things-audit --outcome error
things-audit --since 2026-05-20
things-audit --json | jq                  # for piping
```

First run prompts Keychain access for `audit-key` — click **Always Allow**.

### Redaction (before encryption)

Args are redacted BEFORE encryption, defense-in-depth style: title/notes/checklist content becomes `{sha256, len, type}`; structural fields (IDs, list/area/tag names, dates, booleans) stay literal; anything matching `/token|password|secret|key|auth/i` → `[REDACTED]`. Even if the audit-key leaks, your titles and notes are never in plaintext anywhere in the audit log.

## Security notes

- The Things auth-token is read from Keychain on first use, cached in memory, and zeroed on `SIGTERM`. It is never written to disk by this server or logged in plaintext.
- The audit DB is **SQLCipher-encrypted at rest** with a 256-bit Keychain-held key. Defense in depth on top of FileVault — even with the disk unlocked, another local process can't read the audit history without Keychain access.
- Capture tools (no token) cannot reorganize existing data; the worst they can do is add items to your Inbox.
- The URL scheme is the only write surface used. We do not touch the Things SQLite store directly, so Things upgrades cannot break us.
- See `SECURITY.md` for the full threat model and trust assumptions.

## Token rotation

```sh
security delete-generic-password -s "com.thingsmcp" -a "auth-token"
# Then re-add per step 2 above
```

You should also rotate the token in Things itself (*Settings → General → Manage Things URLs → Reset*) periodically.

## License

MIT (or your preference — set before publishing).
