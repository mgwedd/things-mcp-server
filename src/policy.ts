/**
 * Per-tool policy. Default policy is embedded in config/policy.default.yaml;
 * user override at ~/Library/Application Support/things-mcp/policy.yaml.
 *
 * Decisions:
 *   - "allow"   — execute normally (chat client's approval UI may still gate)
 *   - "dry-run" — return what would happen (URL constructed, not fired)
 *   - "deny"    — reject the call
 *   - "confirm" — ask the owner on the Mac first, in a dialog; run only if
 *                 they click Allow (DECISIONS.md D-017)
 *
 * Rate limits are evaluated per-tool, sliding window.
 *
 * Remote clients (the relay transport) also go through the `remote:` section,
 * which ships read-only (DECISIONS.md D-022).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

export type Decision = "allow" | "dry-run" | "deny" | "confirm";

export const DECISIONS: readonly Decision[] = ["allow", "dry-run", "deny", "confirm"];

export interface RateLimit {
  count: number;
  perSeconds: number;
}

export interface ToolPolicy {
  decision: Decision;
  rateLimit?: RateLimit;
}

export interface PolicyLayer {
  tools: Record<string, ToolPolicy>;
  default: ToolPolicy;
}

export interface Policy extends PolicyLayer {
  /** Applies over the relay only, on top of the rest. */
  remote: PolicyLayer & {
    /** Tools named in the owner's own `remote.tools`; those entries may loosen the policy. */
    ownerTools: ReadonlySet<string>;
  };
}

interface RawToolPolicy {
  decision?: string;
  rate_limit?: string; // e.g. "30/hour", "10/minute", "5/second"
}

interface RawLayer {
  tools?: Record<string, RawToolPolicy>;
  default?: RawToolPolicy;
}

interface RawPolicy extends RawLayer {
  remote?: RawLayer;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_PATH = join(__dirname, "..", "config", "policy.default.yaml");
const USER_PATH = join(
  homedir(),
  "Library",
  "Application Support",
  "things-mcp",
  "policy.yaml",
);

let userPath = USER_PATH;
let cachedPolicy: Policy | null = null;

/** Tests point the owner override somewhere else; no argument restores it. */
export function setUserPolicyPathForTests(path: string = USER_PATH): void {
  userPath = path;
  cachedPolicy = null;
}

export function loadPolicy(): Policy {
  if (cachedPolicy) return cachedPolicy;

  const base = readYaml(DEFAULT_PATH) ?? { tools: {} };
  const user = tryReadYaml(userPath);

  cachedPolicy = normalize(base, user ?? {});
  return cachedPolicy;
}

/** The embedded default policy alone, without the owner's override. */
export function loadDefaultPolicy(): Policy {
  return normalize(readYaml(DEFAULT_PATH) ?? { tools: {} }, {});
}

export function reloadPolicy(): Policy {
  cachedPolicy = null;
  return loadPolicy();
}

/** From least to most restrictive. */
const STRICTNESS: readonly Decision[] = ["allow", "confirm", "dry-run", "deny"];

/**
 * The policy for one tool. For a remote caller the `remote` section applies on
 * top: an entry the owner wrote in their own `remote.tools` decides; otherwise
 * the stricter of the two decisions wins, so neither the shipped remote allows
 * nor a looser `remote.default` undoes what the policy already restricts.
 */
export function getToolPolicy(toolName: string, remote = false): ToolPolicy {
  const policy = loadPolicy();
  const local = policy.tools[toolName] ?? policy.default;
  if (!remote) return local;

  const over = policy.remote.tools[toolName] ?? policy.remote.default;
  const localWins =
    !policy.remote.ownerTools.has(toolName) &&
    STRICTNESS.indexOf(local.decision) > STRICTNESS.indexOf(over.decision);
  return {
    decision: localWins ? local.decision : over.decision,
    rateLimit: over.rateLimit ?? local.rateLimit,
  };
}

// --------------------------- rate limiting ---------------------------------

const buckets = new Map<string, number[]>();

export function checkAndRecordRateLimit(toolName: string, limit: RateLimit): boolean {
  const now = Date.now();
  const windowStart = now - limit.perSeconds * 1000;
  const bucket = (buckets.get(toolName) ?? []).filter((ts) => ts > windowStart);
  if (bucket.length >= limit.count) {
    buckets.set(toolName, bucket);
    return false;
  }
  bucket.push(now);
  buckets.set(toolName, bucket);
  return true;
}

// ------------------------------ helpers ------------------------------------

function readYaml(path: string): RawPolicy | undefined {
  const content = readFileSync(path, "utf8");
  return yaml.load(content) as RawPolicy;
}

function tryReadYaml(path: string): RawPolicy | undefined {
  try {
    return readYaml(path);
  } catch {
    return undefined;
  }
}

function mergeLayer(base: RawLayer, user: RawLayer): RawLayer {
  return {
    tools: { ...(base.tools ?? {}), ...(user.tools ?? {}) },
    default: user.default ?? base.default,
  };
}

function normalizeLayer(raw: RawLayer, fallback: Decision): PolicyLayer {
  const defaultPolicy = normalizeTool(raw.default) ?? { decision: fallback };
  const tools: Record<string, ToolPolicy> = {};
  for (const [name, rt] of Object.entries(raw.tools ?? {})) {
    const normalized = normalizeTool(rt);
    if (normalized) tools[name] = normalized;
  }
  return { tools, default: defaultPolicy };
}

function normalize(base: RawPolicy, user: RawPolicy): Policy {
  return {
    ...normalizeLayer(mergeLayer(base, user), "allow"),
    remote: {
      // With no `remote` section at all, remote callers get nothing.
      ...normalizeLayer(mergeLayer(base.remote ?? {}, user.remote ?? {}), "deny"),
      ownerTools: new Set(Object.keys(user.remote?.tools ?? {})),
    },
  };
}

export function normalizeTool(raw: RawToolPolicy | undefined): ToolPolicy | undefined {
  if (!raw) return undefined;
  const decision = (raw.decision ?? "allow") as Decision;
  if (!DECISIONS.includes(decision)) {
    throw new Error(`Invalid policy decision: ${decision}`);
  }
  const policy: ToolPolicy = { decision };
  if (raw.rate_limit) {
    policy.rateLimit = parseRateLimit(raw.rate_limit);
  }
  return policy;
}

function parseRateLimit(s: string): RateLimit {
  const match = /^(\d+)\s*\/\s*(second|minute|hour|day)s?$/i.exec(s.trim());
  if (!match) {
    throw new Error(`Invalid rate_limit format: ${s} (expected e.g. "30/hour")`);
  }
  const count = parseInt(match[1]!, 10);
  const unit = match[2]!.toLowerCase();
  const perSeconds = unit === "second" ? 1 : unit === "minute" ? 60 : unit === "hour" ? 3600 : 86400;
  return { count, perSeconds };
}
