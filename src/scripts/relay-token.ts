#!/usr/bin/env node
/**
 * things-relay-token: create (or rotate) the token the Mac uses to reach the
 * mac-mcp-relay gateway's agent port.
 *
 * The token is generated here, stored in the macOS Keychain (service
 * "com.thingsmcp", account "relay-agent-token") and never printed. Only its
 * SHA-256 goes to stdout, for the gateway's `--agent-token-hash` install option.
 * Running it again rotates the token; give the gateway the new hash afterwards.
 */

import { createHash, randomBytes } from "node:crypto";

import { KNOWN_ACCOUNTS, setSecret } from "../keychain.js";

async function main(): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  await setSecret(KNOWN_ACCOUNTS.relayToken, token);
  process.stderr.write(
    "Stored a new relay agent token in Keychain (com.thingsmcp / relay-agent-token).\n" +
      "Give this SHA-256 to the gateway (--agent-token-hash), then restart both sides:\n",
  );
  process.stdout.write(`${createHash("sha256").update(token, "utf8").digest("hex")}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`things-relay-token: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
