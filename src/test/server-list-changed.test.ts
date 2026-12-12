/**
 * The server tells clients when its tool list changes.
 *
 * A policy reload (SIGHUP) can turn a tool off or back on, which changes its
 * description in tools/list. A gateway in front of this server, or a client
 * talking to it directly, only learns of that if the server advertises
 * tools.listChanged and sends notifications/tools/list_changed.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import { createServer, reloadPolicyFor } from "../server.js";

async function connected() {
  const server = createServer();
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { server, client };
}

describe("server: tool list changes", () => {
  it("advertises tools.listChanged", async () => {
    const { server, client } = await connected();
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, true);
    await client.close();
    await server.close();
  });

  it("sends list_changed after a policy reload", async () => {
    const { server, client } = await connected();
    let seen = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      seen += 1;
    });
    let reloads = 0;
    const result = await reloadPolicyFor(server, () => {
      reloads += 1;
    });
    assert.deepEqual(result, { announced: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reloads, 1);
    assert.equal(seen, 1);
    await client.close();
    await server.close();
  });

  it("sends nothing when the reload fails", async () => {
    const { server, client } = await connected();
    let seen = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      seen += 1;
    });
    await assert.rejects(
      reloadPolicyFor(server, () => {
        throw new Error("bad yaml");
      }),
      /bad yaml/,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen, 0);
    await client.close();
    await server.close();
  });

  it("keeps the new policy when the notice can't be sent", async () => {
    const { server, client } = await connected();
    await client.close();
    let reloads = 0;
    const result = await reloadPolicyFor(server, () => {
      reloads += 1;
    });
    assert.equal(reloads, 1);
    assert.equal(result.announced, false);
    await server.close();
  });

  it("still lists every tool", async () => {
    const { server, client } = await connected();
    const { tools } = await client.listTools();
    assert.ok(tools.length > 0);
    await client.close();
    await server.close();
  });
});
