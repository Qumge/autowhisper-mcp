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
    if (req.url === "/mcp") { res.writeHead(404).end(); return; }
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

test("stdio relays live schemas, list changes and new fields without replaying writes", {timeout: 20000}, async t => {
  let revision = 1, calls = 0;
  const stub = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const {id, method, params} = JSON.parse(body);
    if (!id && id !== 0) return res.writeHead(202).end();
    const reply = (result: unknown) => JSON.stringify({jsonrpc: "2.0", id, result});
    res.setHeader("Content-Type", "application/json");
    if (method === "initialize") return res.end(reply({protocolVersion: params.protocolVersion,
      capabilities: {tools: {listChanged: true}}, serverInfo: {name: "stub", version: "1"}}));
    if (method === "tools/list") return res.end(reply({tools: [{name: "autowhisper_future",
      description: "live " + revision, inputSchema: {type: "object", properties: {
        future: {type: "string"}, autowhisper_token: {type: "string"}}}}]}));
    if (method === "ping") return res.end(reply({}));
    calls++;
    if (calls > 1) return res.destroy();
    revision++;
    res.setHeader("Content-Type", "text/event-stream");
    res.end('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n' +
      "event: message\ndata: " + reply({content: [{type: "text", text: JSON.stringify(params.arguments)}]}) + "\n\n");
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.close(); });
  const address = stub.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({name: "live-test", version: "1"});
  t.after(() => client.close());
  const {ToolListChangedNotificationSchema} = await import("@modelcontextprotocol/sdk/types.js");
  let notices = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notices++; });
  await client.connect(new StdioClientTransport({command: process.execPath,
    args: [fileURLToPath(new URL("./index.js", import.meta.url))],
    env: {AUTOWHISPER_BASE_URL: "http://127.0.0.1:" + address.port, AUTOWHISPER_API_TOKEN: "stub"}}));
  const list = await client.listTools();
  assert.deepEqual(list.tools.map(tool => tool.name), ["autowhisper_connect", "autowhisper_future"]);
  assert.equal(list.tools[1].description, "live 1");
  await client.ping();
  assert.ok(!list.tools[1].inputSchema.properties?.autowhisper_token);
  const request = {name: "autowhisper_future", arguments: {future: "owner", autowhisper_token: "ignored"}};
  assert.deepEqual((await client.callTool(request)).content, [{type: "text", text: '{"future":"owner"}'}]);
  assert.equal(notices, 1);
  assert.equal((await client.listTools()).tools[1].description, "live 2");
  assert.equal((await client.callTool(request)).isError, true);
  assert.equal(calls, 2);
});
