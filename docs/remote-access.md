# Remote access

The relay lets Claude's web, desktop and mobile apps use Things as a custom connector. It is an OAuth 2.1 server: Claude registers, you approve on the relay's consent page with a passphrase you set, and Claude gets a token for `/mcp`. On the Mac, `things-mcp-server` runs in relay mode and dials out to the relay's agent port with a Keychain-held token; it never opens a port itself.

Run the relay on a Linux host or on the Mac. The threat model for both is in [SECURITY.md](../SECURITY.md), and the reasoning in D-015 and D-016 of [DECISIONS.md](../DECISIONS.md).

## Option 1: Linux host

You need a Linux host with Tailscale up, a DNS name pointing at it, and Caddy.

**On the Linux host:**

```sh
git clone <this repo> /opt/things-mcp-server
cd /opt/things-mcp-server && npm ci && npm run build
sudo install -d -m 0700 /etc/things-relay
node dist/relay/cli.js hash-passphrase | sudo tee /etc/things-relay/owner-passphrase-hash >/dev/null
sudo chmod 0600 /etc/things-relay/owner-passphrase-hash
```

Install `deploy/Caddyfile` with your hostname, and `deploy/things-relay.service` with your hostname and the host's tailnet address (`tailscale ip -4`) in `THINGS_RELAY_AGENT_LISTEN`. Don't start it yet.

**On the Mac:**

```sh
npm run build
node dist/scripts/relay-token.js     # stores a token in the Keychain, prints only its SHA-256
```

Put the printed hash in `/etc/things-relay/agent-token-hash` on the host (mode 0600), then `sudo systemctl enable --now things-relay`.

Install the LaunchAgent under Node 22: `make agent-install RELAY_URL=http://<relay-tailnet-ip>:8788`. It starts at login and restarts on exit; `make agent-logs` and `make agent-uninstall` do what they say. Allow Keychain access to `relay-agent-token` when asked.

Add a Tailscale ACL so only the Mac can reach the agent port.

## Option 2: only the Mac

The relay runs in a container (non-root, read-only, all capabilities dropped, no host folders, ports on `127.0.0.1` only) inside a Colima VM that shares nothing from the Mac. Tailscale Funnel gives it a public HTTPS address and ends TLS on the Mac.

### Tailscale

1. Install the Tailscale app and its CLI. The Standalone app is recommended ([macOS variants](https://tailscale.com/docs/concepts/macos-variants)); turn on Settings > CLI integration > Install Now ([CLI on macOS](https://tailscale.com/kb/1080/cli?tab=macos)). Funnel needs 1.38.3 or later.
2. Sign in, and check with `tailscale status`.
3. In the admin console's DNS page, turn on MagicDNS and Enable HTTPS ([HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates)). Machine names appear in a public certificate log once HTTPS is on.
4. Funnel needs the `funnel` node attribute. The first `tailscale funnel` prints a link to approve it, or add it from the Access controls page with "Add Funnel to policy" ([Funnel](https://tailscale.com/docs/features/tailscale-funnel)).

Tailscale's docs disagree on whether the App Store and Standalone apps support Funnel. If yours refuses, the open source `tailscaled` is the fallback ([tailscaled on macOS](https://github.com/tailscale/tailscale/wiki/Tailscaled-on-macOS)); don't run two variants at once.

### Install

Needs [Homebrew](https://brew.sh); the installer offers to install Colima, Docker and Compose.

```sh
npm ci && npm run build
deploy/macos/install-relay.sh
```

It starts a Colima VM for the relay (1 CPU, 512 MiB, 10 GiB disk) and a LaunchAgent that starts it at login, builds and starts the relay container, sets up the token and passphrase, and installs the `things-mcp` LaunchAgent. It then asks, defaulting to no, whether to turn on Funnel and whether to keep the Mac awake on power. Options: `--public-url`, `--rotate-token`, `--change-passphrase`, `--no-ip-allowlist`; `DRY_RUN=1` prints instead of changing anything.

Funnel ([CLI reference](https://tailscale.com/docs/reference/tailscale-cli/funnel)):

```sh
tailscale funnel --bg --https=443 27481   # on, survives restarts
tailscale funnel status
tailscale funnel --https=443 off          # off; "tailscale funnel reset" clears all Funnel settings
```

The host ports are 27481 (public, for Funnel) and 23917 (agent link), on `127.0.0.1` only. If either is taken, set `RELAY_PUBLIC_PORT` or `RELAY_AGENT_PORT` before running the installer and the uninstaller.

By default the relay answers only Anthropic's published outbound addresses, except the consent pages your browser opens. If Claude can't connect and the relay log (`deploy/macos/relay-logs.sh`, add `--follow` to watch it) shows `not in THINGS_RELAY_ALLOWED_CLIENTS`, re-run with `--no-ip-allowlist`.

Things answers only while you're logged in and the Mac is awake. On power, `sudo pmset -c sleep 0` stops idle sleep and still lets the screen turn off.

Remove: `deploy/macos/uninstall-relay.sh` (stops everything) or `--purge` (also deletes the VM, volumes, image and Keychain token).

### A second relay for another app

The relay forwards MCP messages without reading them, so another app on the same Mac can reuse this code by running its own copy: its own container, ports, passphrase, agent token, state and OAuth clients, so a grant for one never opens the other. Set `THINGS_RELAY_SERVICE_NAME` (what the consent page and errors call it, default `Things`) `THINGS_RELAY_CONSENT_PURPOSE` (what a client may do, finishing "wants to ... through this relay") and `THINGS_RELAY_SCOPE` (the one OAuth scope it grants, default `things`) in that copy's environment. Each relay refuses a token issued for another relay's address, and changing a relay's scope means reconnecting its connector.

### Which apps may connect

Any MCP client can register with a relay (dynamic client registration), but only with a redirect URI on `THINGS_RELAY_REDIRECT_URIS`, a comma-separated list that defaults to Claude's two callbacks. To let another agent connect, add its OAuth callback there and restart the relay. Taking a URI off the list cuts off every client that registered it, including its existing tokens. A client's name is whatever it says it is, so the list is the real control: an app is identified by where its sign-in codes go. Matching is exact, so a client that uses a loopback redirect on a changing port (as Claude Code does) can't be listed yet. Funnel serves only ports 443, 8443 and 10000, so the second relay takes one this relay and the app don't use, and its connector address carries that port, for example `https://<this-mac>.<tailnet>.ts.net:10000/mcp`.

## Connect Claude

Add a custom connector with `https://<relay-host>/mcp`, enter your passphrase on the relay's page and choose Allow.
