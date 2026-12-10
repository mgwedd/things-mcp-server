/**
 * Relay configuration, read from the environment and from credential files.
 *
 * The relay is the Linux half of the split deployment (see DECISIONS.md D-015).
 * It never loads Things code, the Keychain or the audit DB: those stay on the
 * Mac, which dials out to the relay's agent listener.
 *
 * Environment:
 *   THINGS_RELAY_PUBLIC_URL     https origin Claude reaches, e.g. https://things.example.com
 *   THINGS_RELAY_LISTEN         public listener, default 127.0.0.1:8787 (put Caddy in front)
 *   THINGS_RELAY_AGENT_LISTEN   agent listener for the Mac, required; the relay's tailnet IP
 *   THINGS_RELAY_STATE_DIR      where clients and refresh tokens persist; defaults to
 *                               $STATE_DIRECTORY (systemd StateDirectory=)
 *   THINGS_RELAY_CREDENTIALS_DIR  directory holding the two hash files; defaults to
 *                               $CREDENTIALS_DIRECTORY (systemd LoadCredential=)
 *   THINGS_RELAY_REDIRECT_URIS  comma-separated OAuth redirect URIs that may register
 *
 * Credential files (hashes only, never the secrets themselves):
 *   owner-passphrase-hash   output of `things-relay hash-passphrase`
 *   agent-token-hash        hex SHA-256 printed by `things-relay-token` on the Mac
 */

import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";

import { parsePassphraseHash } from "./crypto.js";

export const DEFAULT_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

export const RELAY_SCOPE = "things";

export interface ListenAddress {
  host: string;
  port: number;
}

export interface RelayConfig {
  /** Origin of the relay as Claude sees it; also the OAuth issuer. */
  publicUrl: URL;
  /** The protected resource: publicUrl + /mcp. Tokens are bound to it. */
  resourceUrl: URL;
  listen: ListenAddress;
  agentListen: ListenAddress;
  stateDir: string;
  redirectUris: string[];
  ownerPassphraseHash: string;
  /** SHA-256 of the Mac's agent token. */
  agentTokenHash: Buffer;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  requestTimeoutMs: number;
  maxClients: number;
}

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]", ""]);

/** Parse `host:port` or `[v6]:port`. Refuses wildcard binds and hostnames. */
export function parseListen(raw: string, label: string): ListenAddress {
  const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(raw.trim());
  if (!m) throw new Error(`${label}: expected host:port, got "${raw}"`);
  const host = (m[1] ?? m[2] ?? "").trim();
  const port = Number(m[3]);
  if (WILDCARD_HOSTS.has(host)) {
    throw new Error(`${label}: refusing to bind every interface (${raw}); name one address`);
  }
  if (isIP(host) === 0) {
    throw new Error(`${label}: bind to an IP address, not a hostname (${raw})`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${label}: bad port in "${raw}"`);
  }
  return { host, port };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`THINGS_RELAY_PUBLIC_URL is not a URL: "${raw}"`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error("THINGS_RELAY_PUBLIC_URL must be https (http is allowed for loopback testing only)");
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error("THINGS_RELAY_PUBLIC_URL must be a bare origin, with no path, query or credentials");
  }
  return url;
}

export function parseRedirectUris(raw: string | undefined): string[] {
  const list = (raw ?? DEFAULT_REDIRECT_URIS.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error("THINGS_RELAY_REDIRECT_URIS is empty");
  for (const uri of list) {
    const u = new URL(uri);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) {
      throw new Error(`redirect URI must be https: ${uri}`);
    }
    if (u.hash) throw new Error(`redirect URI must not have a fragment: ${uri}`);
  }
  return list;
}

export function parseAgentTokenHash(raw: string): Buffer {
  const hex = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error("agent-token-hash must be 64 hex characters (a SHA-256 digest)");
  }
  return Buffer.from(hex, "hex");
}

function readCredential(dir: string, name: string): string {
  try {
    return readFileSync(join(dir, name), "utf8");
  } catch (err) {
    throw new Error(`cannot read credential "${name}" from ${dir}: ${err instanceof Error ? err.message : err}`);
  }
}

export function loadRelayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const publicRaw = env.THINGS_RELAY_PUBLIC_URL;
  if (!publicRaw) throw new Error("THINGS_RELAY_PUBLIC_URL is required");
  const publicUrl = parsePublicUrl(publicRaw);

  const agentRaw = env.THINGS_RELAY_AGENT_LISTEN;
  if (!agentRaw) {
    throw new Error("THINGS_RELAY_AGENT_LISTEN is required (the relay's tailnet address, e.g. 100.x.y.z:8788)");
  }

  const stateDir = env.THINGS_RELAY_STATE_DIR ?? env.STATE_DIRECTORY?.split(":")[0];
  if (!stateDir) throw new Error("THINGS_RELAY_STATE_DIR (or systemd StateDirectory=) is required");

  const credDir = env.THINGS_RELAY_CREDENTIALS_DIR ?? env.CREDENTIALS_DIRECTORY;
  if (!credDir) {
    throw new Error("THINGS_RELAY_CREDENTIALS_DIR (or systemd LoadCredential=) is required");
  }
  const ownerPassphraseHash = readCredential(credDir, "owner-passphrase-hash").trim();
  parsePassphraseHash(ownerPassphraseHash);
  const agentTokenHash = parseAgentTokenHash(readCredential(credDir, "agent-token-hash"));

  return {
    publicUrl,
    resourceUrl: new URL("/mcp", publicUrl),
    listen: parseListen(env.THINGS_RELAY_LISTEN ?? "127.0.0.1:8787", "THINGS_RELAY_LISTEN"),
    agentListen: parseListen(agentRaw, "THINGS_RELAY_AGENT_LISTEN"),
    stateDir,
    redirectUris: parseRedirectUris(env.THINGS_RELAY_REDIRECT_URIS),
    ownerPassphraseHash,
    agentTokenHash,
    accessTokenTtlSec: 60 * 60,
    refreshTokenTtlSec: 30 * 24 * 60 * 60,
    requestTimeoutMs: 60_000,
    maxClients: 20,
  };
}
