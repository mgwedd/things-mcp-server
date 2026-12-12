/**
 * AgentHub: the relay's switchboard between Claude's HTTP requests and the
 * single outbound connection from the Mac.
 *
 * The Mac long-polls for queued messages and posts responses back. The hub
 * rewrites every forwarded request id to one of its own, so requests from two
 * Claude sessions that both use id 1 never collide, and maps the response back
 * to the caller's original id.
 *
 * The hub holds messages only in memory and only until they are delivered or
 * time out. It never logs message contents.
 */

import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
} from "@modelcontextprotocol/sdk/types.js";

export const AGENT_OFFLINE = -32000;
export const AGENT_TIMEOUT = -32001;
export const RELAY_BUSY = -32002;

export interface AgentHubOptions {
  /** How long a forwarded request may wait for the Mac's answer. */
  requestTimeoutMs: number;
  /** Most messages that may wait for the Mac at once. */
  queueLimit?: number;
  /**
   * How long after a poll ends the Mac still counts as connected, to cover the
   * moment between one long-poll finishing and the next arriving.
   */
  onlineGraceMs?: number;
  /** Most messages handed to one poll. */
  batchLimit?: number;
  /** What the Mac side is called in error messages; default "Things". */
  serviceName?: string;
  now?: () => number;
}

interface PendingRequest {
  originalId: RequestId;
  resolve: (message: JSONRPCMessage) => void;
  timer: NodeJS.Timeout;
}

interface Waiter {
  resolve: (messages: JSONRPCMessage[]) => void;
  timer: NodeJS.Timeout;
}

export function errorResponse(id: RequestId, code: number, message: string): JSONRPCMessage {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export class AgentHub {
  private readonly queue: JSONRPCMessage[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private waiter: Waiter | undefined;
  private lastSeen = Number.NEGATIVE_INFINITY;
  private counter = 0;
  private closed = false;

  private readonly requestTimeoutMs: number;
  private readonly queueLimit: number;
  private readonly onlineGraceMs: number;
  private readonly batchLimit: number;
  private readonly now: () => number;
  private readonly serviceName: string;

  constructor(opts: AgentHubOptions) {
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.queueLimit = opts.queueLimit ?? 100;
    this.onlineGraceMs = opts.onlineGraceMs ?? 10_000;
    this.batchLimit = opts.batchLimit ?? 50;
    this.now = opts.now ?? Date.now;
    this.serviceName = opts.serviceName ?? "Things";
  }

  /** The Mac counts as connected while a poll is open or shortly after one. */
  isOnline(): boolean {
    return this.waiter !== undefined || this.now() - this.lastSeen < this.onlineGraceMs;
  }

  /**
   * Forward one message from Claude. Requests resolve with the Mac's response
   * (or an error response); notifications resolve with undefined. Responses
   * from Claude are dropped: the Mac never sends requests through the relay.
   */
  forward(message: JSONRPCMessage): Promise<JSONRPCMessage | undefined> {
    if (isJSONRPCRequest(message)) {
      const id = message.id;
      if (this.closed || !this.isOnline()) {
        return Promise.resolve(errorResponse(id, AGENT_OFFLINE, `${this.serviceName} host is not connected`));
      }
      if (this.queue.length + this.pending.size >= this.queueLimit) {
        return Promise.resolve(errorResponse(id, RELAY_BUSY, "Relay is busy; try again shortly"));
      }
      const relayId = `r${++this.counter}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(relayId);
          this.dropQueued(relayId);
          resolve(errorResponse(id, AGENT_TIMEOUT, `${this.serviceName} host did not answer in time`));
        }, this.requestTimeoutMs);
        this.pending.set(relayId, { originalId: id, resolve, timer });
        this.enqueue({ ...message, id: relayId });
      });
    }
    if (isJSONRPCNotification(message)) {
      if (!this.closed && this.isOnline() && this.queue.length < this.queueLimit) this.enqueue(message);
    }
    return Promise.resolve(undefined);
  }

  /**
   * One long-poll from the Mac. Resolves at once with queued messages, or
   * waits up to `waitMs` for some. A newer poll replaces an older one.
   */
  poll(waitMs: number, signal?: AbortSignal): Promise<JSONRPCMessage[]> {
    this.lastSeen = this.now();
    if (this.queue.length > 0 || this.closed) return Promise.resolve(this.drain());

    this.settleWaiter([]);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => this.settleWaiter([], waiter), Math.max(0, waitMs)),
      };
      this.waiter = waiter;
      // A dropped connection is not a sign of life, so it does not refresh lastSeen.
      signal?.addEventListener("abort", () => this.settleWaiter([], waiter, false), { once: true });
    });
  }

  /** Complete the open poll, if any (and only if it is `only`, when given). */
  private settleWaiter(messages: JSONRPCMessage[], only?: Waiter, alive = true): void {
    const w = this.waiter;
    if (!w || (only !== undefined && w !== only)) return;
    this.waiter = undefined;
    clearTimeout(w.timer);
    if (alive) this.lastSeen = this.now();
    w.resolve(messages);
  }

  /** Responses from the Mac. Unknown ids (late, or never ours) are ignored. */
  deliver(messages: readonly unknown[]): number {
    this.lastSeen = this.now();
    let matched = 0;
    for (const m of messages) {
      if (!m || typeof m !== "object") continue;
      const msg = m as JSONRPCMessage;
      if (!isJSONRPCResultResponse(msg) && !isJSONRPCErrorResponse(msg)) continue;
      const relayId = String(msg.id);
      const p = this.pending.get(relayId);
      if (!p) continue;
      this.pending.delete(relayId);
      clearTimeout(p.timer);
      p.resolve({ ...msg, id: p.originalId } as JSONRPCMessage);
      matched++;
    }
    return matched;
  }

  /**
   * Put messages back at the front of the queue, for when a poll's connection
   * closed before they could be written to it.
   */
  requeue(messages: readonly JSONRPCMessage[]): void {
    if (this.closed || messages.length === 0) return;
    this.queue.unshift(...messages);
    if (this.waiter) this.settleWaiter(this.drain());
  }

  /** Fail everything outstanding; used on shutdown. */
  close(): void {
    this.closed = true;
    for (const [relayId, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(errorResponse(p.originalId, AGENT_OFFLINE, "Relay is shutting down"));
      this.pending.delete(relayId);
    }
    this.queue.length = 0;
    this.settleWaiter([]);
  }

  private enqueue(message: JSONRPCMessage): void {
    this.queue.push(message);
    if (this.waiter) this.settleWaiter(this.drain());
  }

  private drain(): JSONRPCMessage[] {
    return this.queue.splice(0, this.batchLimit);
  }

  private dropQueued(relayId: string): void {
    const i = this.queue.findIndex((m) => isJSONRPCRequest(m) && m.id === relayId);
    if (i >= 0) this.queue.splice(i, 1);
  }
}
