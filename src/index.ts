#!/usr/bin/env node
/**
 * things-mcp-server — MCP server entry point.
 *
 * Transports:
 *   - stdio (default; for Cowork / Claude Desktop registration)
 *   - relay (when THINGS_MCP_RELAY_URL is set): dial out to a things-relay
 *     agent listener and serve remote MCP clients through it. The Mac opens
 *     no inbound port. See DECISIONS.md D-015.
 *
 * Tools are registered from src/tools/. Every call passes through executeTool()
 * which applies policy and writes an audit row.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";

import { closeAuditDb } from "./audit.js";
import { clearSecretCache, getRelayAgentToken } from "./keychain.js";
import { reloadPolicy } from "./policy.js";
import { RelayClientTransport, validateRelayUrl } from "./relay-transport.js";
import { executeTool, TOOLS } from "./tools/index.js";

const server = new Server(
  {
    name: "things-mcp-server",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools: Tool[] = TOOLS.map((t) => ({
    name: t.name,
    description:
      t.description +
      (t.requiresToken
        ? " [Reorganize tool: requires Things URL auth-token from Keychain.]"
        : ""),
    inputSchema: zodToJsonSchema(t.inputSchema, { $refStrategy: "none" }) as Tool["inputSchema"],
  }));
  return { tools };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const result = await executeTool(name, args ?? {});

  if (!result.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: ${result.error ?? "unknown error"} (policy: ${result.policyDecision})`,
        },
      ],
    };
  }

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(result.data, null, 2),
      },
    ],
  };
});

// ----------------------------- lifecycle -----------------------------------

async function createTransport(): Promise<Transport> {
  const relayUrl = process.env.THINGS_MCP_RELAY_URL;
  if (!relayUrl) return new StdioServerTransport();
  const baseUrl = validateRelayUrl(relayUrl);
  const token = await getRelayAgentToken();
  process.stderr.write(`things-mcp: serving through relay at ${baseUrl.host}\n`);
  return new RelayClientTransport({ baseUrl, token });
}

async function main(): Promise<void> {
  const transport = await createTransport();
  await server.connect(transport);

  // SIGHUP → reload policy without restart.
  process.on("SIGHUP", () => {
    try {
      reloadPolicy();
      process.stderr.write("things-mcp: policy reloaded\n");
    } catch (err) {
      process.stderr.write(`things-mcp: policy reload failed: ${err instanceof Error ? err.message : err}\n`);
    }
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
  process.stderr.write(`things-mcp: fatal: ${err instanceof Error ? err.stack : err}\n`);
  process.exit(1);
});
