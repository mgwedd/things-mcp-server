# things-mcp-server

An MCP server that exposes [Things 3](https://culturedcode.com/things/) to AI agents, built with security first: the Things token stays in the macOS Keychain, every call is written to an encrypted audit log, and tools are split into capture, reorganize and read tiers with per-tool policy.

**Status:** v0.1.0, alpha. Work in progress, build from source, macOS only.

## How it works

```
MCP client (Claude Desktop, Claude Code, ...)
     │ stdio
     ▼
things-mcp-server
     ├── capture tools    → things:///add, json (create)      no token
     ├── reorganize tools → things:///update, json (update)   token from Keychain
     ├── read tools       → AppleScript against Things        no token
     └── audit log        → SQLite, sensitive fields AES-256-GCM encrypted
```

- **Capture** can only add. The worst a runaway agent can do is fill your Inbox.
- **Reorganize** changes existing items. It loads the Things URL token from the Keychain on first use.
- **Read** uses Things' published AppleScript dictionary. macOS asks for Automation permission the first time.

It never reads the Things database directly; the URL scheme and AppleScript are the only surfaces used.

## Setup

Requires macOS, Things 3 and Node 22.

```sh
make install test build
```

**1. Store your Things URL token.** In Things, open Settings > General > Enable Things URLs > Manage, and copy the token. Then:

```sh
security add-generic-password -s com.thingsmcp -a auth-token -U -w   # prompts for the token
```

**2. Register the server** in your MCP client's config, then restart the client:

```json
{
  "mcpServers": {
    "things": { "command": "node", "args": ["/path/to/things-mcp-server/dist/index.js"] }
  }
}
```

**3. Allow access** when macOS asks: Always Allow for the Keychain items, and Allow for controlling Things (Automation).

## Tools

| Tier | Tools |
|---|---|
| Capture | `add_todo`, `add_project`, `bulk_create`, `create_area`, `create_tag` |
| Reorganize | `update_todo`, `update_project`, `complete_todo`, `cancel_todo`, `complete_project`, `cancel_project`, `reschedule`, `bulk_reorganize`, `clone_project`, `update_area`, `update_tag`, `log_completed` |
| Read | `list_todos` (including the Trash), `get_todo`, `find_todos`, `get_project`, `list_by_deadline_window`, `list_areas`, `list_tags`, `snapshot` |
| Navigate | `show`, `search` |
| Destructive | `delete_todos`, `delete_projects`, `delete_areas`, `delete_tag` (ask first), `empty_trash` (off) |

Deleted to-dos and projects go to the Things Trash and can be restored there until it is emptied. A deleted area or tag cannot be restored.

## Policy

Defaults are in `config/policy.default.yaml`. Override per tool in `~/Library/Application Support/things-mcp/policy.yaml`:

```yaml
tools:
  bulk_reorganize:
    decision: dry-run     # returns what would happen, changes nothing
  update_todo:
    rate_limit: 30/hour
```

Decisions are `allow`, `dry-run`, `deny` and `confirm`. With `confirm`, a dialog on the Mac says what the call will change and waits for you to click Allow; Deny is the default, and no answer in 25 seconds counts as Deny, so nothing destructive runs while you are away. Destructive tools ship as `confirm`, and `empty_trash` as `deny`. Reload with `kill -HUP $(pgrep -f things-mcp-server)`. Remote clients get less: see [Remote access](#remote-access-optional). A reload tells connected clients that the tool list changed (`notifications/tools/list_changed`), so a relay or client that honours it lists the tools again and sees which are turned off.

## Audit log

Every call writes a row to `~/Library/Application Support/things-mcp/audit.db`. Tool name, time, outcome and duration are plain; arguments and errors are encrypted with AES-256-GCM under a key kept in the Keychain. Titles, notes and checklist text are replaced by a hash and length before encryption, so they never appear in the log even if the key leaks.

```sh
npm link                    # optional: puts things-audit on PATH
things-audit --tail 50      # decrypted view; also --tool, --outcome, --since, --json
```

## Remote access (optional)

[mac-mcp-relay](https://github.com/mgwedd/mac-mcp-relay) lets Claude's web and mobile apps use Things as a custom connector, over OAuth with a passphrase you set. It runs as a gateway on the Mac (or a relay on a Linux host), and `things-mcp-server` is one agent behind it, next to any others: the Mac only dials out, and `things-mcp-server` itself never opens a port. Through a gateway the tools are named `things__*`.

Setup for the Things agent is in [docs/remote-access.md](docs/remote-access.md).

**Remote clients are read-only** (Claude Duet, claude.ai; D-022). Over the relay only the read tools are listed: `list_todos`, `find_todos`, `get_project`, `get_todo`, `list_by_deadline_window`, `list_areas`, `list_tags` and `snapshot`. Anything else, including `show` and `search` because they open windows on the Mac, is refused before it runs. Their changes to Things go through eido proposals, which you approve. Local stdio clients are not affected.

The `remote:` section of the policy applies on top of the rest, for relay calls only. To let remote clients use one more tool, name it in your override; that entry then decides for remote calls:

```yaml
remote:
  tools:
    add_todo:
      decision: allow     # keeps the rate limit set for add_todo
```

For tools not named there, the stricter of `remote:` and the normal policy applies, so a read tool you deny under `tools:` is off for remote clients too.

## Unattended use

A client working on its own can rely on this (D-021). Remote clients cannot write unless you allow it (above).

- A write by id checks that the item exists first, and a create returns the new id.
- Every call ends within about 50 seconds. A write that fails or overruns after it was sent says the outcome is unknown: read before retrying. A missing item or a refused Automation permission says nothing was changed.
- Reads run one at a time, because Things answers one at a time. A read that runs out of time says that nothing was read and what to try.
- `list_todos` returns a page (`limit`, default 100, and `offset`); unknown arguments are rejected.
- `bulk_create` takes at most 50 items per call.

The check is that the item exists, not that Things applied the change: the URL scheme reports nothing back, so read the item if it matters.

## Security

- The Things token is read from the Keychain, kept in memory only and cleared on exit. It is never written to disk or logged.
- Capture tools cannot change existing items.
- The gateway (mac-mcp-relay) holds only a hash of this agent's token and cannot reach your files, Keychain or Things.

See [SECURITY.md](SECURITY.md) for the threat model and [DECISIONS.md](DECISIONS.md) for the reasoning behind the design.

Rotate the Things token now and then: reset it in Things (Settings > General > Manage Things URLs > Reset), then run `security delete-generic-password -s com.thingsmcp -a auth-token` and repeat setup step 1.

## License

MIT. See [LICENSE](LICENSE).
