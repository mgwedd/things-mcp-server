/**
 * One time budget per tool call (D-021).
 *
 * The relay gives up on a request after 60 s. A call that runs longer would
 * leave the client with a timeout and no idea whether the change was made, so
 * every call gets one budget that all its steps share: AppleScript, `open`,
 * the owner dialog and the Keychain. No step starts after the budget is spent.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export const CALL_BUDGET_MS = 50_000;

export class DeadlineError extends Error {
  constructor(budgetMs: number) {
    super(`the call did not finish within ${Math.round(budgetMs / 1000)} s`);
    this.name = "DeadlineError";
  }
}

const calls = new AsyncLocalStorage<Call>();

export class Call {
  /** Set once a command that can change Things has been started. */
  writeStarted = false;
  /** Set once a things:/// URL has been handed to `open`. */
  urlSent = false;
  private readonly end: number;

  constructor(readonly budgetMs: number = CALL_BUDGET_MS) {
    this.end = Date.now() + budgetMs;
  }

  remaining(): number {
    return this.end - Date.now();
  }

  /** Run one step of the call, rejecting when the budget runs out. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.remaining() <= 0) throw new DeadlineError(this.budgetMs);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DeadlineError(this.budgetMs)), this.remaining());
    });
    try {
      return await Promise.race([calls.run(this, fn), expired]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * The time a step may take: `wanted`, cut to what is left of the current
 * call. Throws when nothing is left, so a step that would start late never
 * does. Outside a call (CLI, tests of one script) it is just `wanted`.
 */
export function stepTimeout(wanted: number): number {
  const call = calls.getStore();
  if (!call) return wanted;
  const left = call.remaining();
  if (left <= 0) throw new DeadlineError(call.budgetMs);
  return Math.min(wanted, left);
}

/** `promise`, rejecting if the current call's budget runs out first. */
export function withinDeadline<T>(promise: Promise<T>): Promise<T> {
  return calls.getStore()?.run(() => promise) ?? promise;
}

/**
 * A queue of one: each caller waits for the turns taken before it, then holds
 * its own until it calls the release it was given. Waiting counts against the
 * current call's budget; giving up passes the turn on.
 */
export function oneAtATime(): () => Promise<() => void> {
  let last: Promise<void> = Promise.resolve();
  return async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ahead = last;
    last = ahead.then(() => held);
    try {
      await withinDeadline(ahead);
    } catch (err) {
      release();
      throw err;
    }
    return release;
  };
}

export function markUrlSent(): void {
  const call = calls.getStore();
  if (call) call.urlSent = true;
  markWrite();
}

export function markWrite(): void {
  const call = calls.getStore();
  if (call) call.writeStarted = true;
}
