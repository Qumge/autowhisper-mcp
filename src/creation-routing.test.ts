import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("stdio sends the custom default only on direct creation and forwards untyped briefs to CMO", { timeout: 15000 }, async (t) => {
  const posts: Array<{ url?: string; policy?: string | string[]; body: string }> = [];
  const stub = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "POST") posts.push({ url: req.url, policy: req.headers["x-autowhisper-creation-default"], body });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.method === "GET" ? { done: true } :
      req.url === "/api/cmo/message" ? { message_id: 1 } : { request_state: "accepted" }));
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.close(); });
  const address = stub.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "routing-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./index.js", import.meta.url))],
    env: { AUTOWHISPER_BASE_URL: "http://127.0.0.1:" + address.port, AUTOWHISPER_API_TOKEN: "offline-test" },
  }));
  const instruction = "Clay animation with no speech";
  const item = { key: "clay", content_type: "cinematic", direction: instruction,
    format: { narration_mode: "none", story: "The lamp takes off." } };
  const direct = await client.callTool({ name: "autowhisper_create_content", arguments: {
    workspace_id: 12, product_id: 34, request_id: "offline_2136", items: [item],
  } });
  assert.ok(!direct.isError, JSON.stringify(direct.content));
  assert.equal(posts[0].url, "/api/content/tasks");
  assert.equal(posts[0].policy, "custom");
  assert.deepEqual(JSON.parse(posts[0].body).items, [item]);
  const chat = await client.callTool({ name: "autowhisper_cmo", arguments: {
    workspace_id: 12, instruction, request_mode: "auto_freeform",
  } });
  assert.ok(!chat.isError, JSON.stringify(chat.content));
  assert.equal(posts.length, 2);
  assert.equal(posts[1].url, "/api/cmo/message");
  assert.equal(posts[1].policy, undefined);
  const form = new URLSearchParams(posts[1].body);
  assert.equal(form.get("request_mode"), "auto_freeform");
  assert.equal(form.get("message"), instruction);
});
