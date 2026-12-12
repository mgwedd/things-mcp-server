/**
 * Persistent relay state: registered OAuth clients and refresh-token families.
 *
 * One JSON file, mode 0600, in a 0700 directory, rewritten atomically
 * (write to a temp file, fsync, rename). Access tokens and authorization codes
 * are NOT persisted: they are short-lived and kept in memory only, so a relay
 * restart costs one refresh, never a re-consent.
 *
 * Refresh tokens are stored as SHA-256 digests. Registered clients are stored
 * as the SDK returns them, which includes a confidential client's
 * client_secret in cleartext: the SDK's client authentication compares it
 * directly. A client secret alone grants nothing here; every grant also needs
 * the owner's passphrase at the consent page.
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

import { assertOwnerOnly } from "./config.js";

export interface RefreshRecord {
  clientId: string;
  familyId: string;
  scopes: string[];
  resource: string;
  /** Seconds since epoch. */
  expiresAt: number;
}

export interface UsedRefreshRecord {
  familyId: string;
  expiresAt: number;
}

export interface RelayStateData {
  version: 1;
  clients: Record<string, OAuthClientInformationFull>;
  /** Keyed by hex SHA-256 of the refresh token. */
  refreshTokens: Record<string, RefreshRecord>;
  /** Rotated-away refresh tokens, kept until expiry so reuse can be detected. */
  usedRefreshTokens: Record<string, UsedRefreshRecord>;
}

export function emptyState(): RelayStateData {
  return { version: 1, clients: {}, refreshTokens: {}, usedRefreshTokens: {} };
}

export interface StateStore {
  load(): RelayStateData;
  save(state: RelayStateData): void;
}

/** In-memory store, for tests. */
export class MemoryStateStore implements StateStore {
  private snapshot = JSON.stringify(emptyState());
  load(): RelayStateData {
    return JSON.parse(this.snapshot) as RelayStateData;
  }
  save(state: RelayStateData): void {
    this.snapshot = JSON.stringify(state);
  }
}

export class FileStateStore implements StateStore {
  private readonly file: string;

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Refresh-token hashes and client secrets live here. A directory that was
    // made earlier with a looser mode is refused rather than silently used.
    assertOwnerOnly(dir, "relay state directory");
    this.file = join(dir, "relay-state.json");
  }

  load(): RelayStateData {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw err;
    }
    const parsed = JSON.parse(raw) as Partial<RelayStateData>;
    if (parsed.version !== 1) throw new Error(`unsupported relay state version in ${this.file}`);
    return {
      version: 1,
      clients: parsed.clients ?? {},
      refreshTokens: parsed.refreshTokens ?? {},
      usedRefreshTokens: parsed.usedRefreshTokens ?? {},
    };
  }

  save(state: RelayStateData): void {
    const tmp = `${this.file}.tmp-${process.pid}`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }
}
