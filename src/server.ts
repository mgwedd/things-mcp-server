/**
 * The MCP server itself: tool listing, tool calls and policy reloads.
 *
 * Kept apart from src/index.ts, which picks a transport and starts the
 * process, so tests can drive the server over an in-memory transport.
 * Every call passes through executeTool(), which applies policy and writes an
 * audit row.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { getToolPolicy, reloadPolicy } from "./policy.js";
import { RelayClientTransport } from "./relay-transport.js";
import { executeTool, toolAdvertisement, TOOLS, type CallOptions } from "./tools/index.js";

/** Sent to clients at initialize; some are agents working unattended. */
export const SERVER_INSTRUCTIONS =
  "Read before writing: look up the item and its id first. " +
  "If a write ends in an error that says the outcome is unknown, or times out, never retry it " +
  "without reading Things first; it may already have happened. " +
  "A tool whose description says it asks the owner on the Mac is refused when nobody is there to answer.";

/**
 * The server for a transport. Whatever arrives over the relay is a remote
 * client and gets the remote policy (D-022).
 */
export function createServerFor(transport: Transport, deps?: CallOptions["deps"]): Server {
  return createServer({ remote: transport instanceof RelayClientTransport, deps });
}

export function createServer({ remote = false, deps }: CallOptions = {}): Server {
  const server = new Server(
    {
      name: "things-mcp-server",
      version: "0.1.0",
    },
    {
      capabilities: {
        // A policy reload can change what tools/list says, so clients are
        // told when it changes (reloadPolicyFor).
        tools: { listChanged: true },
      },
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools: Tool[] = [];
    for (const t of TOOLS) {
      const { decision } = getToolPolicy(t.name, remote);
      // A remote client is not told about tools it may not call.
      if (remote && decision === "deny") continue;
      tools.push(toolAdvertisement(t, decision));
    }
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const result = await executeTool(name, args ?? {}, { remote, deps });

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

  return server;
}

/**
 * Reload the policy file (on SIGHUP). A reload can turn tools off or back on,
 * which changes what tools/list says about them, so connected clients are
 * sent notifications/tools/list_changed. A failed reload keeps the old policy,
 * sends nothing and throws.
 *
 * The new policy applies even when the notice can't be sent (the relay is
 * down, say): the result says so, and a gateway lists the tools again when
 * this server reconnects.
 */
export async function reloadPolicyFor(
  server: Server,
  reload: () => unknown = reloadPolicy,
): Promise<{ announced: true } | { announced: false; error: string }> {
  reload();
  try {
    await server.sendToolListChanged();
    return { announced: true };
  } catch (err) {
    return { announced: false, error: err instanceof Error ? err.message : String(err) };
  }
}
