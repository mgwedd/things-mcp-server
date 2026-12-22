#!/usr/bin/env node
/**
 * things-mcp-server — MCP server entry point.
 *
 * Transports:
 *   - stdio (default; for Cowork / Claude Desktop registration)
 *   - relay (when THINGS_MCP_RELAY_URL is set): dial out to a things-relay
 *     agent listener and serve remote MCP clients through it. The Mac opens
 *     no inbound port. See DECISIONS.md D-015. Remote clients are read-only
 *     by default (D-022).
 *
 * The server itself lives in src/server.ts. Tools are registered from
 * src/tools/. Every call passes through executeTool() which applies policy
 * and writes an audit row.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { closeAuditDb } from "./audit.js";
import { clearSecretCache, getRelayAgentToken } from "./keychain.js";
import { logLine } from "./log.js";
import { RelayClientTransport, validateRelayUrl } from "./relay-transport.js";
import { createServerFor, reloadPolicyFor } from "./server.js";

// ----------------------------- lifecycle -----------------------------------

async function createTransport(): Promise<Transport> {
  const relayUrl = process.env.THINGS_MCP_RELAY_URL;
  if (!relayUrl) return new StdioServerTransport();
  const baseUrl = validateRelayUrl(relayUrl);
  const token = await getRelayAgentToken();
  logLine(`things-mcp: serving through relay at ${baseUrl.host}`);
  return new RelayClientTransport({ baseUrl, token });
}

async function main(): Promise<void> {
  const transport = await createTransport();
  const server = createServerFor(transport);
  server.onerror = (err) => logLine(`things-mcp: ${err.message}`);
  await server.connect(transport);

  // SIGHUP → reload policy without restart.
  // A reload can turn tools off or on, so connected clients are told the
  // tool list changed and can list it again.
  process.on("SIGHUP", () => {
    reloadPolicyFor(server).then(
      (result) =>
        logLine(
          result.announced
            ? "things-mcp: policy reloaded"
            : `things-mcp: policy reloaded, but clients were not told (${result.error})`,
        ),
      (err: unknown) => logLine(`things-mcp: policy reload failed: ${err instanceof Error ? err.message : err}`),
    );
  });

  // Graceful shutdown: zero all cached secrets, close the audit DB.
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      void transport.close().catch(() => undefined);
      clearSecretCache();
      closeAuditDb();
      process.exit(0);
    });
  }
}

main().catch((err) => {
  logLine(`things-mcp: fatal: ${err instanceof Error ? err.stack : err}`);
  process.exit(1);
});
