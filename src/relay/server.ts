/**
 * The relay's two HTTP surfaces.
 *
 * publicApp (behind Caddy or Tailscale Funnel, reachable from the internet):
 *   /.well-known/*, /register, /authorize, /token, /revoke   SDK OAuth router
 *   POST /consent                                            owner passphrase form
 *   POST /mcp                                                MCP Streamable HTTP, bearer required
 *
 * agentApp (bound to the relay's tailnet address only, for the Mac):
 *   GET  /agent/poll?wait=25    long-poll for queued MCP messages
 *   POST /agent/deliver         the Mac's responses
 *
 * The relay holds no Things credential and runs no tool. It forwards MCP
 * messages to the Mac, where policy, the Keychain token and the encrypted
 * audit log stay.
 */

import express, { type NextFunction, type Request, type Response } from "express";

import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidClientError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isJSONRPCErrorResponse, isJSONRPCRequest, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import type { RelayConfig } from "./config.js";
import { setConsentHeaders } from "./consent.js";
import { safeEqual, sha256 } from "./crypto.js";
import { AGENT_OFFLINE, AGENT_TIMEOUT, AgentHub, RELAY_BUSY } from "./hub.js";
import { RelayOAuthProvider } from "./oauth.js";
import type { StateStore } from "./store.js";

export const MAX_POLL_WAIT_SEC = 30;

export interface Relay {
  publicApp: express.Express;
  agentApp: express.Express;
  hub: AgentHub;
  provider: RelayOAuthProvider;
  close(): void;
}

export interface CreateRelayOptions {
  store: StateStore;
  now?: () => number;
  /** Rate limits are on by default; tests that run many flows may relax them. */
  disableRateLimit?: boolean;
}

function log(line: string): void {
  process.stderr.write(`things-relay: ${line}\n`);
}

const FORWARDING_ERRORS = new Set([AGENT_OFFLINE, AGENT_TIMEOUT, RELAY_BUSY]);

/**
 * One log line for a request the relay itself could not get answered: the Mac
 * was not connected, did not answer in time, or the queue was full. It names
 * the MCP method and, for tools/call, the tool; never arguments or results.
 * Errors that come back from the Mac are its own business and are not logged.
 */
export function forwardFailureLine(request: JSONRPCMessage, reply: JSONRPCMessage | undefined): string | undefined {
  if (!reply || !isJSONRPCErrorResponse(reply) || !FORWARDING_ERRORS.has(reply.error.code)) return undefined;
  if (!isJSONRPCRequest(request)) return undefined;
  const name = request.method === "tools/call" && typeof request.params?.name === "string" ? ` (${request.params.name.slice(0, 64)})` : "";
  return `mcp ${request.method.slice(0, 64)}${name}: ${reply.error.message}`;
}

/**
 * The SDK answers a request in a protocol revision it does not speak with
 * 400 and a non-standard error, which tells a newer client to fall back to
 * initialize. Say that plainly instead of looking like a failure.
 */
export function transportErrorLine(message: string): string {
  const m = /Unsupported protocol version: (\S+)/.exec(message);
  if (m) return `mcp: client asked for protocol ${m[1]}, which this relay does not speak; answered 400 so it can fall back to an older one`;
  return `mcp transport: ${message}`;
}

/**
 * Pages the owner's browser loads during sign-in. They come from wherever the
 * owner is, not from Claude's servers, so a client allowlist cannot cover them.
 * The passphrase, its lockout and the rate limits guard them instead.
 */
const BROWSER_PATHS = new Set(["/authorize", "/consent"]);

function isBrowserPath(path: string): boolean {
  const p = path.toLowerCase().replace(/\/+$/, "");
  return BROWSER_PATHS.has(p);
}

function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
}

export function createRelay(config: RelayConfig, opts: CreateRelayOptions): Relay {
  const hub = new AgentHub({
    requestTimeoutMs: config.requestTimeoutMs,
    serviceName: config.serviceName,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const provider = new RelayOAuthProvider({
    publicUrl: config.publicUrl,
    resourceUrl: config.resourceUrl,
    redirectUris: config.redirectUris,
    ownerPassphraseHash: config.ownerPassphraseHash,
    serviceName: config.serviceName,
    consentPurpose: config.consentPurpose,
    scope: config.scope,
    accessTokenTtlSec: config.accessTokenTtlSec,
    refreshTokenTtlSec: config.refreshTokenTtlSec,
    maxClients: config.maxClients,
    store: opts.store,
    ...(opts.now ? { now: opts.now } : {}),
  });

  // ------------------------------------------------------------ public ---
  const publicApp = express();
  publicApp.disable("x-powered-by");
  // The TLS proxy (Caddy, or Tailscale on the Mac) sets X-Forwarded-For.
  // Trust only that proxy, so rate limits and the allowlist key on the real
  // client address and nobody can spoof it. Default "loopback"; the container
  // uses one hop, because Tailscale reaches it through the runtime's port
  // forward and overwrites the header.
  publicApp.set("trust proxy", config.trustProxy);
  const allowed = config.allowedClients;
  if (allowed) {
    publicApp.use((req, res, next) => {
      if (isBrowserPath(req.path) || allowed.allows(req.ip)) {
        next();
        return;
      }
      log(`refused ${req.method} ${req.path} from ${req.ip ?? "unknown"}: not in THINGS_RELAY_ALLOWED_CLIENTS`);
      res.status(403).type("text").send("Forbidden");
    });
  }
  publicApp.use(hostHeaderValidation([config.publicUrl.hostname]));
  publicApp.use(securityHeaders);

  // The stored client secret is a digest, so check the presented secret here,
  // in constant time, and hand the SDK's own client authentication the digest.
  publicApp.post(
    ["/token", "/revoke"],
    express.urlencoded({ extended: false, limit: "16kb" }),
    (req: Request, res: Response, next: NextFunction) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const check = provider.checkClientSecret(body.client_id, body.client_secret);
      if (check.kind === "invalid") {
        res.status(400).json(new InvalidClientError("Invalid client_secret").toResponseObject());
        return;
      }
      if (check.kind === "ok") body.client_secret = check.storedSecret;
      next();
    },
  );

  const rateLimit = opts.disableRateLimit ? { rateLimit: false as const } : {};
  publicApp.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.publicUrl,
      baseUrl: config.publicUrl,
      resourceServerUrl: config.resourceUrl,
      scopesSupported: [config.scope],
      resourceName: `${config.serviceName} (via relay)`,
      authorizationOptions: { ...rateLimit },
      tokenOptions: { ...rateLimit },
      revocationOptions: { ...rateLimit },
      clientRegistrationOptions: { ...rateLimit },
    }),
  );

  publicApp.post("/consent", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    setConsentHeaders(res, config.redirectUris);
    // The pending id is an unguessable single-use value in the form; a
    // cross-site POST is refused outright as a second layer.
    const origin = req.get("origin");
    if (origin !== undefined && origin !== config.publicUrl.origin) {
      res.status(403).type("text").send("Cross-site request refused.");
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pendingId = typeof body.pending === "string" ? body.pending : "";
    const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
    const allow = body.decision === "allow";
    try {
      const outcome = await provider.completeConsent(pendingId, passphrase, allow);
      if (outcome.kind === "redirect") {
        log(allow ? "consent granted" : "consent denied");
        res.redirect(302, outcome.location);
      } else if (outcome.kind === "page") {
        if (outcome.status === 401) log("consent: wrong passphrase");
        if (outcome.status === 429) log("consent: locked out or busy");
        res.status(outcome.status).type("html").send(outcome.html);
      } else {
        res.status(outcome.status).type("text").send(outcome.message);
      }
    } catch (err) {
      log(`consent error: ${err instanceof Error ? err.message : "unknown"}`);
      res.status(500).type("text").send("Something went wrong.");
    }
  });

  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: [config.scope],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.resourceUrl),
    // RFC 8707 audience check: a token issued for any other resource is refused,
    // not just one this relay never issued.
    expectedResource: config.resourceUrl,
  });

  publicApp.post("/mcp", bearer, express.json({ limit: "1mb" }), async (req, res) => {
    // Stateless Streamable HTTP: one transport per POST, JSON responses only.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    transport.onmessage = (message: JSONRPCMessage) => {
      void hub
        .forward(message)
        .then((reply) => {
          const line = forwardFailureLine(message, reply);
          if (line) log(line);
          return reply ? transport.send(reply) : undefined;
        })
        .catch((err: unknown) => log(`forward failed: ${err instanceof Error ? err.message : "unknown"}`));
    };
    transport.onerror = (err) => log(transportErrorLine(err.message));
    res.on("close", () => {
      void transport.close();
    });
    try {
      await transport.start();
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log(`mcp request failed: ${err instanceof Error ? err.message : "unknown"}`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    }
  });

  // Stateless: no standalone SSE stream and no sessions to delete.
  publicApp.all("/mcp", (_req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed" } });
  });

  publicApp.use((_req, res) => {
    res.status(404).type("text").send("Not found");
  });

  // ------------------------------------------------------------- agent ---
  const agentApp = express();
  agentApp.disable("x-powered-by");
  agentApp.use(securityHeaders);
  agentApp.use((req, res, next) => {
    const header = req.get("authorization") ?? "";
    const m = /^Bearer (\S+)$/.exec(header);
    if (!m || !m[1] || !safeEqual(sha256(m[1]), config.agentTokenHash)) {
      log("agent: rejected unauthenticated request");
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    next();
  });

  agentApp.get("/agent/poll", async (req, res) => {
    const requested = Number(req.query.wait ?? 25);
    const waitSec = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), MAX_POLL_WAIT_SEC) : 25;
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const messages = await hub.poll(waitSec * 1000, abort.signal);
    if (res.writableEnded || res.destroyed) {
      hub.requeue(messages);
      return;
    }
    if (messages.length === 0) {
      res.status(204).end();
    } else {
      res.status(200).json(messages);
    }
  });

  agentApp.post("/agent/deliver", express.json({ limit: "4mb" }), (req, res) => {
    const body: unknown = req.body;
    const messages = Array.isArray(body) ? body : [body];
    hub.deliver(messages);
    res.status(204).end();
  });

  agentApp.use((_req, res) => {
    res.status(404).json({ error: "not found" });
  });

  return {
    publicApp,
    agentApp,
    hub,
    provider,
    close: () => hub.close(),
  };
}
