# Remote access

Claude's web, desktop and mobile apps reach Things through [mac-mcp-relay](https://github.com/mgwedd/mac-mcp-relay): an OAuth 2.1 gateway that runs on the Mac, or a relay on a Linux host. On the Mac, `things-mcp-server` runs in relay mode and dials out to the gateway's agent port with a Keychain-held token; it never opens a port itself. Installing, running and removing the gateway is described in that repo (`docs/setup.md`), and so is its threat model (`SECURITY.md`).

## The Things agent

1. Build, and create the agent token. It is stored in the Keychain; only its SHA-256 is printed.

   ```sh
   npm ci && npm run build
   node dist/scripts/relay-token.js
   ```

2. Give the hash to the gateway (in mac-mcp-relay): `deploy/macos/install.sh ... --upstream things --agent-token-hash <hash>`, with the other options from its `docs/setup.md`.

3. Install the agent's LaunchAgent under Node 22, pointing at the gateway's agent port: `make agent-install RELAY_URL=http://127.0.0.1:23917` (for a Linux relay, `http://<relay-tailnet-ip>:8788`). It starts at login and restarts on exit; `make agent-logs` and `make agent-uninstall` do what they say. Allow Keychain access to `relay-agent-token` when asked.

4. In Claude, add the gateway's `https://<relay-host>/mcp` as a custom connector.

After a `git pull`, `deploy/macos/update-agent.sh` rebuilds and restarts the agent; a failed build leaves the running one as it was. mac-mcp-relay's `deploy/macos/update.sh` runs it for you.

Things answers only while you're logged in and the Mac is awake.

Remote clients are read-only: only the read tools are listed, and changes go through eido proposals. The `remote:` section of the policy loosens this per tool (see [Remote access in the README](../README.md#remote-access-optional), D-022).

## The relay in this repo

`src/relay/`, `deploy/things-relay.service` and `deploy/macos/install-relay.sh` are the relay mac-mcp-relay was split out of (D-015, D-016). Don't install it for new setups. It stays as the way back described in mac-mcp-relay's `docs/moving-over.md`: after removing the gateway, `deploy/macos/install-relay.sh` starts the old Things relay again, and `deploy/macos/uninstall-relay.sh` removes it.
