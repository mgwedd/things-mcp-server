/**
 * RelayClientTransport: the Mac's side of remote access.
 *
 * Instead of listening for connections, the Mac dials out to the relay's
 * agent listener, long-polls for MCP messages and posts responses back. The
 * Mac opens no inbound port and needs no Funnel. The MCP Server, executeTool(),
 * policy, the Things token and the audit log are exactly the ones the stdio
 * transport uses.
 *
 * A rejected token (401) will not fix itself, so it is logged and retried
 * only every few minutes.
 *
 * Nothing here logs message contents; only status codes and timings.
 */

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { JSONRPCMessageSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { logLine } from "./log.js";

/** The largest body the relay accepts on /agent/deliver. */
export const MAX_DELIVER_BYTES = 4 * 1024 * 1024;

export interface RelayClientOptions {
  /** Base URL of the relay's agent listener, e.g. http://100.101.102.103:8788 */
  baseUrl: URL;
  /** The agent token; the relay holds only its SHA-256. */
  token: string;
  pollWaitSec?: number;
  maxBackoffMs?: number;
  /** Wait after the relay rejects the token. */
  unauthorizedRetryMs?: number;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

/** 100.64.0.0/10, the range Tailscale assigns. */
function isTailnetV4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 100 && b >= 64 && b <= 127;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** Tailscale's IPv6 range, fd7a:115c:a1e0::/48. */
function isTailnetV6(host: string): boolean {
  return /^\[fd7a:115c:a1e0:/i.test(host);
}

/**
 * Accept https anywhere, or plain http only to loopback or a tailnet address
 * (WireGuard already encrypts tailnet traffic). Refuse credentials, query or
 * fragment in the URL so the token can only travel in a header.
 */
export function validateRelayUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("THINGS_MCP_RELAY_URL is not a URL");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("THINGS_MCP_RELAY_URL must not contain credentials, a query or a fragment");
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && (isLoopback(url.hostname) || isTailnetV4(url.hostname) || isTailnetV6(url.hostname))) {
    return url;
  }
  throw new Error("THINGS_MCP_RELAY_URL must be https, or http to a loopback or tailnet (100.64.0.0/10) address");
}

/**
 * A short reason for a failed poll. Node's fetch reports network failures as
 * "fetch failed" with the real cause (ECONNREFUSED, ECONNRESET, ...) on
 * `cause`. Never includes headers, so the agent token cannot leak.
 */
export function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code.slice(0, 64);
    const msg = (cause as { message?: unknown }).message;
    if (typeof msg === "string" && msg.length > 0) return msg.slice(0, 120);
  }
  return err.message.slice(0, 120) || err.name;
}

export class RelayClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;

  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly pollWaitSec: number;
  private readonly maxBackoffMs: number;
  private readonly unauthorizedRetryMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (line: string) => void;
  private readonly abort = new AbortController();
  private running = false;
  private loop: Promise<void> | undefined;

  constructor(opts: RelayClientOptions) {
    this.baseUrl = opts.baseUrl;
    this.token = opts.token;
    this.pollWaitSec = opts.pollWaitSec ?? 25;
    this.maxBackoffMs = opts.maxBackoffMs ?? 5_000;
    this.unauthorizedRetryMs = opts.unauthorizedRetryMs ?? 5 * 60_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.log = opts.log ?? ((line) => logLine(`things-mcp relay: ${line}`));
  }

  async start(): Promise<void> {
    if (this.running) throw new Error("RelayClientTransport already started");
    this.running = true;
    this.loop = this.pollLoop();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const url = new URL("agent/deliver", this.endpointBase());
    const body = this.deliverBody(message);
    if (body === undefined) return;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
          body,
          signal: this.abort.signal,
        });
        if (res.ok) return;
        lastError = new Error(`deliver returned HTTP ${res.status}`);
        if (res.status === 401 || res.status === 413) break;
      } catch (err) {
        lastError = err;
        if (this.abort.signal.aborted) break;
      }
      await this.sleep(250 * 2 ** attempt);
    }
    const error = lastError instanceof Error ? lastError : new Error("deliver failed");
    this.log(`could not deliver a message (${describeFetchError(error)}); it is lost`);
    throw error;
  }

  /**
   * The request body for one message. The relay refuses bodies over its
   * limit, which would leave the caller waiting, so an oversized response is
   * swapped for a small error.
   */
  private deliverBody(message: JSONRPCMessage): string | undefined {
    const body = JSON.stringify([message]);
    if (Buffer.byteLength(body) <= MAX_DELIVER_BYTES) return body;
    this.log(`a message of ${Buffer.byteLength(body)} bytes is over the relay's limit`);
    if (!("id" in message) || "method" in message) return undefined;
    return JSON.stringify([
      {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32603, message: "Result too large for the relay; ask for less (limit, max)." },
      },
    ]);
  }

  async close(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort();
    await this.loop?.catch(() => undefined);
    this.onclose?.();
  }

  private endpointBase(): URL {
    // Treat the configured URL as a directory so "agent/poll" appends to it.
    const base = new URL(this.baseUrl.href);
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    return base;
  }

  private async pollLoop(): Promise<void> {
    let backoff = 0;
    let wasConnected = false;
    let lastReason = "";
    while (this.running) {
      try {
        const url = new URL("agent/poll", this.endpointBase());
        url.searchParams.set("wait", String(this.pollWaitSec));
        const res = await this.fetchImpl(url, {
          headers: { authorization: `Bearer ${this.token}` },
          // A dead connection must not hang the loop past the relay's wait.
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout((this.pollWaitSec + 10) * 1000)]),
        });
        if (res.status === 204) {
          if (!wasConnected) this.log("connected");
          wasConnected = true;
          lastReason = "";
          backoff = 0;
          continue;
        }
        if (res.status === 401) {
          this.log(
            "ERROR: the relay rejected the agent token (HTTP 401). Remote access is down until the relay " +
              `has this Mac's token hash; trying again in ${Math.round(this.unauthorizedRetryMs / 1000)} s`,
          );
          wasConnected = false;
          lastReason = "";
          await this.sleep(this.unauthorizedRetryMs);
          continue;
        }
        if (res.status !== 200) throw new Error(`poll returned HTTP ${res.status}`);
        if (!wasConnected) this.log("connected");
        wasConnected = true;
        lastReason = "";
        backoff = 0;
        const body: unknown = await res.json();
        const items = Array.isArray(body) ? body : [body];
        for (const item of items) {
          const parsed = JSONRPCMessageSchema.safeParse(item);
          if (!parsed.success) {
            this.onerror?.(new Error("relay sent a message that is not JSON-RPC; ignored"));
            continue;
          }
          this.onmessage?.(parsed.data);
        }
      } catch (err) {
        if (!this.running) break;
        // Say why, once per distinct reason, so a helper that never connects
        // (wrong port, rejected token, relay down) is not silent.
        const reason = describeFetchError(err);
        if (wasConnected) this.log(`disconnected (${reason}); retrying`);
        else if (reason !== lastReason) this.log(`cannot reach the relay (${reason}); retrying`);
        lastReason = reason;
        wasConnected = false;
        backoff = Math.min(this.maxBackoffMs, backoff === 0 ? 1000 : backoff * 2);
        await this.sleep(backoff / 2 + Math.random() * (backoff / 2));
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.abort.signal.aborted) return resolve();
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(() => {
        this.abort.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
