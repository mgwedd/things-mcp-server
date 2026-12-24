# Design decisions

ADR-style record of major design choices. Read before refactoring — most "this seems weird, let me clean it up" instincts are answered here.

Newest at the top. Each entry: **context** (what we were facing), **decision** (what we chose), **alternatives considered**, **consequences** (what we accept by choosing this).

---

## D-024 — A list is read in one go, and reads take turns

**Context.** `list_todos` for Today ran past the 45 s script limit on a busy Mac. The script looped `repeat with t in (to dos of list "Today")`. AppleScript does not read the list first: `t` stays "item 5 of to dos of list ...", so each of the eleven properties of each row is its own Apple event, and each makes Things work out the list again. A page of 100 is about 1,100 events, and a list that changed meanwhile could mix two to-dos in one row. Nothing kept two reads apart either, so parallel calls slowed each other until all of them ran out.

**Decision.**

- `list_todos` for a built-in list or a project asks for `properties of to dos ...`: one event for the page, and each record holds one to-do, so its fields always belong together. A list longer than the page asks only for that range. Area and project names, and the order of several tags, still cost an event each, for the to-dos that have them.
- If that script fails (a compile error, a record without an expected field, a count that does not match), the item-by-item script runs in the same call, and the log says so with the error number only. It does not run after a timeout, or when Things cannot be reached.
- Every script that walks a list first puts the list in a variable, so it is worked out once and each row is a to-do by id. Areas and tags stay item by item, because their projects have to be left out.
- Reads take turns in the process, and waiting counts against the call's 50 s. The checks around a write do not queue.
- A read that runs out of time says that nothing was read, that Things is probably busy, and what to try. Nothing retries it.

**Alternatives.**

- *One bulk read per property (`name of to dos of list ...`).* Needs matching nine lists by position, and Things leaves out the to-dos without a project from `name of project of to dos ...`.
- *Only the list in a variable.* Still eleven events per row; it is the fallback.
- *A longer time limit.* The relay gives up at 60 s.

**Consequences.**

- Pro: a page of 100 to-dos takes from 2 to about 300 events instead of about 1,100, and Things works out the list twice.
- Con: a long read delays the reads behind it.
- Con: written without a Mac. That `properties` returns one record per to-do comes from another project's measurements ([che-things-mcp #6](https://github.com/PsychQuant/che-things-mcp/issues/6)); the range form and the area and project fields of the record are not confirmed, and are what the fallback is for. `THINGS_LIVE=1 npm test` on a Mac with Things open compares both ways of reading, without changing anything.

---

## D-023 — This repo is an agent behind mac-mcp-relay, not a relay

**Context.** The relay written here (D-015, D-016, D-018) moved to [mac-mcp-relay](https://github.com/mgwedd/mac-mcp-relay), which became a gateway in front of several agents (its D-019 and D-020). The copy left in this repo was kept for rollback only.

**Decision** (the owner's).

- Remove the relay: `src/relay/`, its deploy files, container image, installer, watchdog and tests, and the `express` dependency.
- Keep the agent: `relay-transport.ts`, `things-relay-token`, `THINGS_MCP_RELAY_URL`, the `com.thingsmcp.relay` LaunchAgent, `update-agent.sh` and the Keychain item `relay-agent-token`. Their names do not change, so an installed agent keeps working.
- Relay behaviour, security and installation are decided in mac-mcp-relay. Rolling back to a Things-only relay is done from that repo.
- Supersedes D-015, D-016 and D-018 as far as they describe the relay. The agent's side of D-015 (dial out, long-poll, Keychain token) stands.

**Alternatives.** Keeping the old relay for rollback: two copies of an internet-facing server, one of them unmaintained.

**Consequences.**

- Pro: one relay to patch and review, and no public server code in the repo that holds the Things code.
- Con: the old installer is only in git history; mac-mcp-relay's `docs/moving-over.md` covers removing an old install.

---

## D-022 — Remote clients are read-only

**Context.** Claude Duet and claude.ai reach Things through the relay, with the same policy as the local clients on the Mac: captures and reorganizing ran there with nobody watching. eido now has proposals, where a remote assistant suggests a change and the owner approves it.

**Decision** (the owner's).

- Over the relay, only read-tier tools are allowed by default. Everything else is denied, including `show` and `search`, which open windows on the Mac. Remote changes to Things go through eido proposals.
- Local stdio clients (Claude Desktop, Claude Code on the Mac) keep the normal policy.
- The policy file gains a `remote:` section, the same shape as the top level (`default`, `tools`), applied to relay calls only. A tool the owner names in their own `remote.tools` takes that entry's decision. Any other tool takes the stricter of `remote:` and the normal policy, so the shipped read allows do not undo an owner's deny, and a looser `remote.default` does not turn off a `confirm`. A remote entry without a rate limit keeps the normal one.
- Denied tools are left out of the remote `tools/list`, and a call to one is refused before anything runs, with an audit row and a message naming eido proposals.
- A call is remote when it arrives on `RelayClientTransport`. Nothing the client sends changes that.
- The policy for destructive tools in the relay itself is not decided here; it is left to mac-mcp-relay issue #12.

**Alternatives.**

- *The owner override alone.* A `deny` there also stops the local clients.
- *`confirm` for remote writes.* A dialog on the Mac does not reach an owner who is away, and eido proposals already carry the approval.

**Consequences.**

- Pro: a compromised relay, connector or remote agent cannot change Things or move the screen by default.
- Con: remote capture stops working unless the owner allows it per tool.
- Con: remote reads still expose Things content, as before.

---

## D-017 — Every Things operation gets a tool; destructive ones ask the owner on the Mac

**Context.** The server exposed 18 tools and left out what Things can do only through AppleScript: deleting to-dos, projects, areas and tags, emptying the Trash, creating and changing areas and tags, and logging completed items. The owner wants every operation available as a tool, with policy deciding what runs, rather than missing tools. The concrete need was 23 duplicate test areas that no tool could remove. D-005 rejected an in-server prompt because the chat client already asks before each tool call. That holds for a local client, but a remote client reaches the server through the relay (D-015, D-016), and a client's approval setting can be "always allow". A delete that cannot be undone needs a check the owner controls and the agent cannot answer.

**Decision.**

- Add the missing tools: `get_todo`, `create_area`, `update_area`, `create_tag`, `update_tag`, `cancel_todo`, `complete_project`, `cancel_project`, `log_completed`, `delete_todos`, `delete_projects`, `delete_areas`, `delete_tag`, `empty_trash`; and the Trash in `list_todos`. Status changes use the URL scheme, like the existing reorganize tools. Areas, tags, deletes and logging use AppleScript, because the URL scheme has no commands for them.
- AppleScript tools that change existing data call the Keychain token as a gate even though AppleScript does not need it, so the capture/reorganize split still holds: a capture-only install (no token) cannot rename, delete or empty anything.
- Deletes take ids, never names (area names repeat), at most 50 per call, and fetch each item by id before deleting it. `delete_todos` skips ids that are projects.
- Add a fourth decision, `confirm`. After validation and the rate limit, the server reads what the call would remove from Things and shows it in a native dialog (osascript `display dialog`, or the same dialog through Things when osascript may not interact from a LaunchAgent). Deny is the default and the cancel button; no answer in 25 seconds is Deny. Only Allow runs the tool. Every outcome is audited; the dialog text is never logged.
- Defaults: deletes `confirm` with rate limits, `empty_trash` `deny`, the rest `allow` with rate limits. The tool list tells clients which tools will ask or are off, and carries MCP's readOnly and destructive hints.
- Reads by area and tag query that area or tag directly, instead of reading all of Anytime and filtering, which took over 45 seconds with many to-dos.

**Alternatives.**

- *Leave destructive operations out.* Safe, but the owner then deletes by hand in Script Editor, with no audit row and no preview.
- *Allow deletes and rely on the client's approval.* The client may be remote or set to always allow, and its prompt shows tool arguments (ids), not what they name.
- *A Swift helper with Touch ID.* Stronger proof of presence, but a native helper and build step (D-005's objection still stands for that).

**Consequences.**

- Pro: one audited path for every operation, with a preview the owner reads on their own screen.
- Pro: fails closed. With the screen locked or nobody at the Mac, every confirm tool is refused.
- Con: confirm tools wait up to 25 seconds, and do not work unattended. Set one to `allow` in the override to change that.
- Con: the AppleScript for area and tag properties (`collapsed`, `keyboard shortcut`, `parent tag`) follows the Things dictionary but has fewer real-Mac test runs than the URL-scheme tools.

## D-021 — Safe to drive unattended

(D-019 and D-020 are mac-mcp-relay's, which shares this numbering.)

**Context.** An agent now uses these tools through mac-mcp-relay with nobody watching. `open` exits 0 whatever Things does with a URL, so a write to a missing item looked successful, creates returned no id, and one call could run for two minutes against the relay's 60 s limit. A client in that position repeats writes it cannot confirm.

**Decision.**

- **Writes by id** first ask Things, by AppleScript, what the id is. A missing id or the wrong kind fails and sends nothing; a bulk update checks all of them first.
- **Creates** stay on the URL scheme, then report the new id: the ids of items with that exact title are read before and after `open`, and the new one is returned. If none appears, the result is "outcome unknown". Creates run one at a time in the process, so two calls with the same title cannot take each other's id; the wait counts against the call's budget. The alternatives were creating by AppleScript, which has no checklist items, headings, "This Evening", reminders or natural-language dates (D-001), and x-callback-url, which needs an app bundle registered to receive the callback.
- **One budget per call** of 50 s, shared by AppleScript, `open` and the owner dialog. No step starts after it is spent. A write that fails or overruns once something was sent says the outcome is unknown, unless the answer shows nothing changed: Things said the item or parent tag does not exist, or macOS refused the Apple event (-1743) before any URL was sent.
- **Strict inputs.** Unknown arguments are rejected; `bulk_reorganize` accepts only updates with the documented fields, 50 at most; `bulk_create` takes 50 items at most, with one-line, trimmed titles.
- **Hints** say what a tool does: overwriting and ending tools are destructive, `show` and `search` are not read-only, and only repeatable calls are idempotent.

**Consequences.**

- Pro: a success means the item was there, or the new one is.
- Con: a write costs one more AppleScript round trip, a create two or more.
- Con: an id check cannot see a wrong or reset auth token; Things rejects the URL and the call still reports success.
- Con: a create of the same title by someone else in the same seconds would be reported too.
- Con: when the budget runs out, the running `osascript` or `open` is killed, but Things may already have acted on what it was sent.

---

## D-018 — The relay's VM is supervised by a watchdog, and its build compiles the relay alone

**Superseded** by D-023: the relay now lives in mac-mcp-relay.

**Context.** The relay's Colima VM stopped about 40 minutes after install and nothing started it again. The LaunchAgent ran `colima start` in the foreground with KeepAlive on failure, but the installer had already started the VM, so the agent's start returned at once with success and launchd never ran it again. Separately, the image build compiled the whole project, which peaks near 260 MiB in tsc, inside a 512 MiB VM that also runs Docker.

**Decision.**

- Replace the start-once agent with a watchdog: a LaunchAgent that runs `relay-watchdog.sh` at load and every 60 seconds. It does nothing while the VM runs; when it is stopped, it logs the time and the tail of Lima's host log and the VM's serial console (where an out-of-memory kill or kernel panic shows), then starts it.
- `relay-status.sh` shows each part's state; `relay-memory.sh` shows the VM's and the container's memory now and at peak, and with `--build` measures a rebuild.
- The image compiles only `src/relay` (`tsconfig.relay.json`), which peaks near 160 MiB.

**Alternatives.** KeepAlive on the foreground colima process: colima's foreground mode exits when the VM is already up, so the agent would loop or give up. Raising the VM's memory: possible, but measure first; the owner wants a small footprint.

**Consequences.** A stopped VM is back within about a minute, with a log line saying why it stopped. The watchdog does not restart the VM on purpose stops by the uninstaller, which boots it out first.

## D-016 — Mac-only remote access: the relay in a hardened container on the Mac, behind Tailscale Funnel

**Superseded** by D-023: the relay now lives in mac-mcp-relay.

**Context.** The owner wants Claude to reach Things with only the Mac, no Linux host, and wants it to need little upkeep: minimal overhead, one install step, always on. D-015 put the relay on Linux and rejected Funnel on the Mac because it would put an internet listener and the OAuth code on the machine that holds the Things token, the audit key and an unlocked user session. That rejection was about running all of it in one process as the owner. It does not rule out running the same relay on the Mac with a real boundary around it.

**Decision.** Keep D-015's split, and let both halves run on the Mac:

- **The relay runs in a container** (`deploy/macos/Dockerfile`, `compose.yaml`). On macOS every container runs inside a small Linux VM, so the relay is separated from the owner's account by a hypervisor as well as by the container. The container runs as a non-root user with a read-only root filesystem, every capability dropped, `no-new-privileges`, a memory, CPU and process cap, no folder from the Mac mounted, and its own bridge network. The image has node and the relay's runtime dependencies only (npm and yarn removed), is built from the checkout with no install scripts, and starts from a digest-pinned `node:22-alpine`.
- **Only relay state is persistent**, on two named volumes: registered clients and refresh-token hashes (read-write), and the two credential hashes (read-only to the relay, written by one-shot containers with no network).
- **Ports are published on the Mac's `127.0.0.1` only**: 27481 for Funnel, 23917 for the agent link. Inside the container the relay binds its own `eth0` address (new `@eth0:8787` listen syntax), because loopback inside a container cannot be published and binding every interface is still refused.
- **`things-mcp` stays a LaunchAgent in the owner's session** and dials `127.0.0.1:23917` with the same Keychain-held bearer token. It still opens no listener.
- **Public HTTPS comes from Tailscale Funnel**, proxying `https://<mac>.<tailnet>.ts.net` to `127.0.0.1:27481`. TLS ends in `tailscaled` on the Mac; Funnel's relay servers pass the encrypted stream through. `tailscaled` keeps the public `Host` and sets `X-Forwarded-For` to the client address, overwriting any value the client sent.
- **The relay trusts exactly one proxy hop in the container** (`THINGS_RELAY_TRUST_PROXY=1`), because `tailscaled`'s connection reaches it through the runtime's port forward rather than from loopback. Trusting every hop (`true`) is refused in code.
- **An optional client allowlist** (`THINGS_RELAY_ALLOWED_CLIENTS`). The installer sets it to Anthropic's published outbound ranges (`160.79.104.0/21`, `153.61.208.0/20`), so registration, token, revocation, metadata and `/mcp` answer only Claude's servers. `/authorize` and `/consent` stay open, because the owner's browser loads them from wherever the owner is.
- **The relay refuses credential files that every user can read or anyone else can write, and a state directory that every user can read.** This applies on Linux too.
- **One installer, `deploy/macos/install-relay.sh`**, offers to install Colima, Docker and Compose with Homebrew, starts the relay's own Colima VM and a LaunchAgent that starts it at login, builds the image, sets up the token and passphrase, starts the container (`restart: unless-stopped`), installs the `things-mcp` LaunchAgent, checks both ports, and then asks, defaulting to no, before turning on Funnel and before setting the Mac not to sleep on power.

**Runtime.** The owner chose **Colima**: open source (MIT), installed with Homebrew, and scriptable end to end, so the installer can set it up with no app settings to click. The relay gets its own Colima profile, `things-relay`, so it does not depend on or disturb Colima's default VM:

- *Small.* 1 CPU, 512 MiB of memory and 10 GiB of disk, against Colima's defaults of 2, 2 and 100. The relay uses about 30 MB; the rest is the VM's own Linux and Docker.
- *Nothing shared in.* Colima mounts the owner's home folder into its VM, writable, by default. The installer starts the profile with `--mount none`, so a container escape into the VM finds no host files.
- *Apple's virtualization* (`--vm-type vz`) on Apple silicon with macOS 13 or later; Colima's default elsewhere.
- *Docker context untouched* (`--activate=false`); the scripts talk to the profile's own socket.
- *Start at login* from a LaunchAgent (`com.thingsmcp.colima`) that runs `colima start things-relay --foreground`. `brew services start colima` would only start the default profile.

*OrbStack* has a lower idle cost and starts at login from a setting, but is closed source and configured by hand; the compose file still works with it, run by hand. *Docker Desktop* is heavier, installs a privileged helper and needs a paid licence for larger businesses. *Apple's `container` tool* needs macOS 26 and Apple silicon and does not yet document restart policies, start at login or compose.

**Alternatives.**

- *The relay as a hidden macOS user (`_thingsrelay`) under launchd.* The first version of this decision. Lighter (no VM), but the boundary is a Unix user on the owner's own kernel, there is no sandbox beyond it, and setting it up needs `sudo` for `dscl`, a root-owned code folder and a LaunchDaemon. Replaced: the container gives a stronger boundary with no `sudo` at install.
- *Cloudflare Tunnel.* Truly outbound-only and well hardened, but TLS ends at Cloudflare's edge, so Cloudflare sees bearer tokens, the passphrase on the consent page and every Things title and note that passes through. It also needs a domain on Cloudflare, or a quick tunnel whose URL changes on every start and so cannot be an OAuth issuer. Rejected for privacy.
- *ngrok and similar hosted tunnels.* Same plaintext problem as Cloudflare.
- *The relay in the `things-mcp` process, or as the owner's user.* One process to compromise for everything: the Things token, the audit key and the Keychain. Rejected.
- *Keep the Linux relay (D-015).* Still supported and still the stronger isolation. This decision adds an option; it does not replace D-015.

**Consequences.**

- Pro: one machine, nothing to rent, no `sudo` to install. The Mac opens no port on the LAN or router; Funnel traffic arrives over Tailscale's existing outbound connection.
- Pro: no third party sees plaintext. TLS ends on the Mac.
- Pro: a relay compromise lands in an unprivileged, read-only container inside a VM, with no view of the owner's files or Keychain.
- Con: the Colima VM reserves 512 MiB of memory and costs a little battery. The relay itself uses about 30 MB.
- Con: the IP allowlist rests on Anthropic's published ranges. If they change, Claude's calls get 403 until the list is updated; the relay logs every refusal with the address. The ranges are shared by every Anthropic customer, so the allowlist narrows who can try, and the passphrase and tokens remain the real gate.
- Con: with one trusted hop, a process on the Mac that connects to `127.0.0.1:27481` directly can choose its own `X-Forwarded-For`. Local processes are already inside the boundary that matters (they run beside the Keychain), so this is accepted.
- Con: the Funnel hostname is public and lasts as long as the machine's name.
- Con: Things answers only while the Mac is awake and logged in. When it sleeps, Claude gets a connection error.
- CLAUDE.md rule 7 is reworded: the rule is now "no listener in `things-mcp`", not "no listener on the Mac", and it names the only allowed shape for a relay on the Mac.

---

## D-015 — Remote access through a Linux relay the Mac dials out to

**Superseded** by D-023 for the relay, which now lives in mac-mcp-relay; the Mac dialling out still holds.

**Context.** The owner wants Claude (claude.ai, the phone app, Claude Duet) to reach Things as a custom connector. A custom connector needs a public HTTPS URL and an OAuth sign-in Claude accepts (dynamic client registration, PKCE, refresh). Things itself can only be driven from a Mac (D-008, D-014), and the owner wants the internet-facing part on Linux with the Mac opening no inbound port. Task #17 planned "HTTP transport + bearer auth" on the Mac behind Tailscale; that alone can't serve Claude's connector, which lives outside the tailnet and only speaks OAuth.

**Decision.** Split the server:

- **Linux relay (`src/relay/`, `things-relay`).** Public HTTPS (Caddy in front, relay on loopback). It is an OAuth 2.1 authorization server built on the MCP SDK's router: registration only for allowlisted redirect URIs (Claude's callback), owner passphrase on the consent page (scrypt, lockout), opaque tokens stored as SHA-256, 1-hour access tokens in memory, 30-day rotating refresh tokens with reuse detection, every token bound to the relay's `/mcp` resource. `/mcp` is stateless Streamable HTTP. The relay holds no Things credential, runs no tool and writes no audit row.
- **Mac (`RelayClientTransport`).** `things-mcp` with `THINGS_MCP_RELAY_URL` set dials out to the relay's agent listener, which binds to the relay's tailnet address only, and long-polls for MCP messages. It authenticates with a 256-bit agent token from Keychain (`relay-agent-token`); the relay keeps only its SHA-256. The same `Server`, `executeTool()`, policy, Things token and encrypted audit log serve both stdio and relay mode.

**Alternatives.**

- *HTTP transport on the Mac plus Tailscale Funnel.* Simplest, but puts an internet listener and the OAuth code on the machine that holds the Things token, the audit key and an unlocked user session, and Funnel is a public ingress into the Mac.
- *HTTP transport on the Mac, tailnet only, bearer token (the original #17).* Good for a client on the tailnet, but Claude's connector is not on it.
- *A hosted relay or a third-party tunnel.* Puts tool traffic through someone else's server.
- *Things Cloud API on Linux.* Rejected in D-014.

**Consequences.**

- Pro: the Mac opens no port, needs no Funnel, and keeps every secret it had. A compromised relay can call the tools the Mac's policy allows while it holds the agent link, but cannot read the Things token, the audit key or the Keychain.
- Pro: CLAUDE.md rule 7 holds and is stronger: the public HTTP surface requires an OAuth bearer bound to the resource, and the agent link requires its own Keychain-held bearer even on the tailnet.
- Con: the relay sees tool arguments and results in plaintext in memory while forwarding them. It never logs or stores them, but it is one more host to patch and trust.
- Con: one more moving part. When the Mac is offline, tool calls fail fast with "Things host is not connected".
- Con: the relay is Linux and Node, outside the "Apple-only" convention. Only `src/relay/` is cross-platform; it imports no Things, AppleScript, Keychain or audit code.
- Con: refresh tokens and registered clients persist in a 0600 JSON file under the relay's state directory. Deleting it revokes everything.
- Policy is unchanged: remote callers get exactly the tools `policy.yaml` allows. A stricter remote policy is a follow-up if wanted.

---

## D-014 — URL scheme + AppleScript, not the reverse-engineered Things Cloud API

**Context.** Discovered `arthursoares/things-cloud-sdk` (Go SDK for the reverse-engineered Things Cloud sync protocol) and `wbopan/things-cloud-mcp` (MCP server built on it, public hosted endpoint at `thingscloudmcp.com`). Both bypass the local Mac entirely — direct HTTPS to Things' sync servers, no AppleScript, no URL scheme, no macOS dependency. Tempting for Phase 2 because it would let Pepper run on a Linux VPS instead of requiring the camper MBP.

**Decision.** Keep our URL-scheme + AppleScript approach. Do not adopt the Cloud API.

**Alternatives.**

- Cloud API via the Go SDK. Faster, no Mac required, real-time push notifications, batch ops.
- Hosted `thingscloudmcp.com`. Zero-setup, but multi-user shared server.

**Consequences.**

- Pro: No password leaves the machine. Our Keychain item holds a scope-bounded URL-scheme auth-token; the Cloud API requires the master Things Cloud username + password (or OAuth-flavored access that holds the same blast radius). The token can be rotated in Things settings; the password can't be scoped without losing all access.
- Pro: Documented, supported surfaces. AppleScript dictionary and URL scheme are maintained by Cultured Code for compatibility. The Cloud API is reverse-engineered, undocumented ("no official API documentation available, all requests need to be reverse engineered" — SDK README). Could break on any Things release. Could trigger account flags for non-Things-app User-Agents.
- Pro: Smaller TCC blast radius. AppleScript → Things3 only. Cloud-API credentials can do anything in your account from anywhere on the internet.
- Con: Mac dependency stays. Phase 2 still needs the camper MBP rather than a $50 Linux VPS.
- Con: No native change-detection push. Pepper has to poll or be triggered by tool calls. **Worth borrowing the *pattern* from `arthursoares/things-cloud-sdk` — its sync engine emits 40+ semantic events (`TaskMovedToToday`, `TaskCompleted`, `TaskTagsChanged`).** We can implement a poll-based version on AppleScript: periodic snapshot → diff → emit events to a local SQLite log. Same primitive, same trust model. Tracked for the future as a `things-watcher` companion.
- Con: AppleScript latency (~500ms/call) and URL-scheme rate limit (250 items / 10s). Acceptable for personal-EA volumes.

The `thingscloudmcp.com` hosted version is a hard no regardless — multi-user server with everyone's Things Cloud credentials in a Fly.io volume is exactly the pattern this project exists to avoid (see the broader "I don't trust those connect-CRUD" stance that started this whole conversation).

---

## D-013 — Token in macOS Keychain, not env var or config file

**Context.** The Things URL scheme requires an auth-token for `update-*` and `json` (with update operations). It has to live somewhere the server can read at runtime.

**Decision.** Store in macOS Keychain under service `com.thingsmcp`, account `auth-token`. Set interactively via `security add-generic-password -w` (no value on argv → password prompt, never in shell history). Read lazily on first reorganize call via `security find-generic-password -w`. Cached in memory after first read, zeroed on `SIGTERM`.

**Alternatives.**

- Env var in `claude_desktop_config.json` (hald/things-mcp pattern). Plaintext on disk, no ACL story.
- `.env` file in repo or home. Same issue.
- Hardcoded constant. Comically bad.

**Consequences.**

- Pro: macOS does the at-rest encryption + ACL gating. First access prompts user once ("Always Allow"). FileVault is the floor.
- Pro: Token never appears in any file the user might `cat` or commit.
- Con: macOS-only. Doesn't matter — this whole project is macOS-only.
- Con: Keychain ACL whitelists a specific binary path. If an attacker replaces `node` at that path, they read the token without prompting. Mitigation tracked as future work (sign + hash-pin the binary).

---

## D-012 — Field-level AES-256-GCM, not SQLCipher

**Context.** Audit log needs encryption at rest (FileVault only protects when disk locked; an unlocked-but-logged-in Mac with another local process can exfil the file). Want defense in depth.

**Decision.** Use plain `better-sqlite3` and AES-256-GCM with per-row IVs and tool-name AAD. Encrypted columns: `args_redacted`, `error`. Plaintext columns: `id, ts, tool, outcome, duration_ms, policy_decision` (these are low-sensitivity structural data and let `sqlite3` CLI do aggregate queries without the key).

**Alternatives.**

- SQLCipher via `better-sqlite3-multiple-ciphers`. **Tried, didn't work.** Prebuilds lag the main `better-sqlite3`, build-from-source via node-gyp fails on Node 22 even with Xcode CLT current. Spent a build cycle on it before pivoting.
- `@journeyapps/sqlcipher`. React-Native-flavored, awkward.
- Encrypt only when reading. Doesn't help: the file at rest is still cleartext.

**Consequences.**

- Pro: Zero native-build pain. `better-sqlite3` has rock-solid prebuilts for Node 22 on macOS arm64/x64.
- Pro: Aggregate queries (`COUNT(*)`, `AVG(duration_ms)` by tool) work with plain `sqlite3` CLI — no key needed.
- Pro: Defense-in-depth on top of redaction. Even with the audit-key compromised, titles/notes are never plaintext anywhere because `redactArgs()` hashes them BEFORE encryption.
- Con: `things-audit` CLI needed for decrypted view (small, lives in `src/scripts/audit-view.ts`).
- Con: SQLCipher would give whole-DB encryption including the schema columns. We accept exposing timestamps, tool names, outcomes, and timing — those are the least sensitive parts.

---

## D-011 — `clone_project` via Things' native `duplicate=true`, not YAML templates

**Context.** Need a way to bootstrap new projects with a standard shape (new rental → onboarding/repairs/tenants/finance headings + starter todos).

**Decision.** Keep "Template: X" projects in a Templates Area inside Things itself. `clone_project` calls `things:///update-project?id=X&duplicate=true&title=Y&area=Z`. Native Things behavior, single source of truth.

**Alternatives.**

- YAML templates in `templates/*.yaml` + a substitution engine. We built this, used it briefly, deleted it.
- Hardcoded templates in TS. Same problem at a different layer.

**Consequences.**

- Pro: Templates editable in Things on every device. No parallel definition to drift.
- Pro: One mechanism (`update-project`) handles cloning. Less code.
- Con: User has to remember to maintain template projects. Documented in README.

---

## D-010 — In-memory TTL cache for snapshot, no disk persistence

**Context.** Hot reads of Areas/Tags/Projects during agent reasoning shouldn't re-spawn AppleScript every time.

**Decision.** 60-second in-memory cache in `src/snapshot.ts`. No disk persistence. CLI `things-mcp-snapshot --write path` for explicit ephemeral dumps.

**Alternatives.**

- Persistent snapshot.json. Built, deleted. Things itself is the source of truth (syncs via cloud across devices); a local stale file becomes a coordination problem we don't need.
- No cache at all. Acceptable but wastes time on multi-step agent reasoning that lists Areas + Tags + something else in quick succession.

**Consequences.**

- Pro: Always fresh enough (60s window). No staleness anxiety.
- Pro: No file to corrupt, garbage-collect, or sync.
- Con: Restarts lose the cache. Negligible — first call is ~500ms.

---

## D-009 — Consolidated `list_todos` tool, not one tool per built-in list

**Context.** Original design had `list_inbox`, `list_today`, `list_by_area`, `list_by_tag`. Adding Anytime/Upcoming/Someday/Logbook would push tool count to ~22.

**Decision.** Single `list_todos({from: "inbox" | ... | "area" | "tag" | "project", name?, id?})` tool. Net count went 18 → 18 while adding 4 capabilities.

**Alternatives.**

- Separate tool per list. Familiar shape, larger MCP tool advertisement context.

**Consequences.**

- Pro: Smaller LLM context footprint.
- Pro: Easier to extend (new built-in list = one enum addition).
- Con: Slightly less self-documenting for the LLM. Mitigation: good tool description.

---

## D-008 — AppleScript reads, not direct SQLite

**Context.** Need to read Things data: Areas, Tags, Projects, To-dos. Two paths exist.

**Decision.** AppleScript via Apple's published Things3 dictionary. `osascript -e <script>`. Parse TSV output.

**Alternatives.**

- Direct SQLite read of `~/Library/Group Containers/JLMPQHK86H.com.culturedcode.ThingsMac/.../main.sqlite` (the hald/things-mcp / `things.py` approach).

**Consequences.**

- Pro: Supported surface. Cultured Code maintains AppleScript dictionary compatibility. SQLite schema can change without warning.
- Pro: TCC scope is "Automation → Things3 only," granted on first call. SQLite path requires Full Disk Access — grants read of the entire user home directory.
- Con: Slower per call (~500ms vs <50ms). Acceptable for agent workloads. Mitigated by snapshot TTL cache.
- Con: TSV parsing is fiddly. Mitigation: shared `AS_HELPERS` block + sentinel separator (`␃NOTES_BEGIN␃...␄NOTES_END␄`) for notes that can contain anything.

---

## D-007 — Three trust tiers (capture / reorganize / read)

**Context.** Need a structural way to separate "low-risk" from "modifies existing data" tool calls so policy and audit have something natural to gate on.

**Decision.** Three groups:

- **Capture** (no token): `add_*`, `bulk_create`. The Things URL scheme doesn't require auth for additions.
- **Reorganize** (token required): `update_*`, `complete_*`, `reschedule`, `clone_project`, `bulk_reorganize`.
- **Read** (no token, AppleScript only): `list_*`, `find_*`, `get_*`, `snapshot`.

Each tier has different policy defaults, different rate-limit settings, and different audit-log scrutiny.

**Alternatives.**

- Flat tool list with per-tool config. Possible but loses the structural insight that the URL scheme already gates writes.

**Consequences.**

- Pro: Compromise of a capture flow can't escalate to mutating existing data.
- Pro: Maps naturally to LLM tool choice (capture = "free", reorganize = "be careful", read = "free").
- Con: A few tools blur the line (`complete_todo` is sugar over `update_todo`; both are reorganize). Accept the duplication.

---

## D-006 — Zod for input validation and MCP advertisement

**Context.** MCP's `inputSchema` field expects JSON Schema. Want to express schemas once in TypeScript and have them validated at runtime + advertised over MCP.

**Decision.** Zod schemas in `src/types.ts`. Zod's `z.toJSONSchema` (draft-7, input side) converts them for the `tools/list` response.

**Alternatives.**

- Hand-written JSON Schemas + Ajv. More boilerplate, easier to drift.
- Native MCP SDK validators. Coverage gaps.

**Consequences.**

- Pro: One source of truth. TypeScript types derive from Zod schemas via `z.infer`.
- Pro: When MCP spec `2026-07-28` lifts to JSON Schema 2020-12, our schemas should validate as-is (composition, refs and conditionals are all supported by `z.toJSONSchema`).
- Con: Bundle size slightly larger than hand-written.

---

## D-005 — No "prompt" policy tier; rely on Cowork's tool approval UI

**Context.** proto-mcp's design has a `prompt` decision that fires an NSAlert for destructive operations. We considered the same.

**Decision.** Skip in-server prompts. Policy decisions are `allow` / `dry-run` / `deny` only. The chat client (Cowork / Claude Desktop) already provides per-tool approval UI; duplicating it in the MCP would create two prompts for one action.

**Alternatives.**

- Implement NSAlert-via-Swift-helper like proto-mcp. More code, more native deps, redundant UI.

**Consequences.**

- Pro: Less code, no Swift helper, no Touch-ID integration burden.
- Pro: Consistent with how every other MCP server behaves (let the client handle approval UX).
- Con: We rely on the client to actually gate destructive ops. For Cowork this is true. If the user adds another client that doesn't gate, every reorganize tool runs unprompted. Mitigation: `dry-run` policy decision is a strong default for new clients while building trust.

---

## D-004 — TypeScript / Node, not Python or Rust

**Context.** Pick a language for the broker, MCPs, and supporting tools.

**Decision.** TypeScript on Node 22 throughout.

**Alternatives.**

- Python (hald/things-mcp uses this; broad MCP ecosystem; user knows less Python).
- Rust (memory safety; smaller TCB for the broker; user not Rust-fluent).
- Go (proto-mcp uses this; aligns with MCP server idiom).

**Consequences.**

- Pro: Plays to the user's expertise. Fast iteration.
- Pro: Official `@modelcontextprotocol/sdk` is mature in TS.
- Pro: Type system helps with policy correctness.
- Con: V8 is a larger TCB than Rust or Go for trust-critical code. Accepted for v1; revisit if/when the broker handles cross-MCP routing.

---

## D-003 — Stdio transport for v1, HTTP transport later

**Context.** MCP supports stdio (subprocess) and HTTP/SSE transports.

**Decision.** Ship stdio only for v1. HTTP transport added later when remote access is needed (Phase 2 — camper MBP via Tailscale).

**Alternatives.**

- HTTP from day one. Premature; adds auth + network surface for a use case that's not yet active.

**Consequences.**

- Pro: Simpler v1. Stdio auth is implicit (subprocess runs as the user).
- Con: Defers the work. When we build HTTP transport (task #17), target MCP spec `2026-07-28` (stateless protocol core) directly rather than the older session-based `2025-11-25` model.

---

## D-002 — No "prompt" elicitation tooling; LLM proposes, user accepts via chat

**Context.** Per ADHD-friendly design, capture should be zero-friction. But triage involves Claude proposing Area/Tag/schedule for items, and the user approving.

**Decision.** Triage happens in the chat conversation. Claude calls `list_todos({from: "inbox"})`, reasons about each, proposes a `bulk_reorganize` JSON, and asks the user once for batch approval. No special elicitation tool; the chat IS the UI.

**Alternatives.**

- MCP elicitation/prompt features. Adds surface area for one workflow.

**Consequences.**

- Pro: Works in any chat client without special support.
- Pro: Decisions are visible in conversation history.

---

## D-001 — Things 3 (not Apple Reminders, Todoist, Notion, etc.)

**Context.** Pick a task system.

**Decision.** Things 3 — already the user's daily-driver, has URL scheme + AppleScript, syncs across iOS/Mac/Watch/Vision via Things Cloud (no third-party cloud), supports rich structure (Areas → Projects → Headings → Todos → Checklists).

**Alternatives.**

- Apple Reminders: weaker structure, EventKit binary permission.
- Todoist / Notion: third-party cloud, broad OAuth scopes.
- Things 3: chosen.

**Consequences.**

- Pro: User-owned data on user-owned devices. Things Cloud is E2E for paid plans.
- Pro: Rich structure maps cleanly to multi-domain life (Rentals / Camper / Athena / Work / Personal).
- Con: Mac-only. Acceptable — the user's life centers on Apple devices.

---

## Adding a decision

When making a non-trivial design call, add a new entry at the TOP (newest first). Template:

```md
## D-NNN — Short imperative title

**Context.** What were we facing? What constraints?

**Decision.** What we chose. Specific enough that a fresh agent can reproduce the choice.

**Alternatives.** What else we considered and why we passed.

**Consequences.** What we accept by choosing this. Pros and cons honestly.
```

Bump the number, don't reuse old ones.
