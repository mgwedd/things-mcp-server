#!/usr/bin/env node
/**
 * things-relay-token: create (or rotate) the token the Mac uses to reach the
 * relay's agent listener.
 *
 * The token is generated here, stored in the macOS Keychain (service
 * "com.thingsmcp", account "relay-agent-token") and never printed. Only its
 * SHA-256 goes to stdout, for the relay's `agent-token-hash` credential file.
 * Running it again rotates the token; update the relay's hash afterwards.
 */

import { randomBytes } from "node:crypto";

import { KNOWN_ACCOUNTS, setSecret } from "../keychain.js";
import { sha256Hex } from "../relay/crypto.js";

async function main(): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  await setSecret(KNOWN_ACCOUNTS.relayToken, token);
  process.stderr.write(
    "Stored a new relay agent token in Keychain (com.thingsmcp / relay-agent-token).\n" +
      "Put this SHA-256 in the relay's agent-token-hash credential, then restart both sides:\n",
  );
  process.stdout.write(`${sha256Hex(token)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`things-relay-token: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
