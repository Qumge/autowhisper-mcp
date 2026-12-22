import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PingRequestSchema, CallToolRequestSchema, ListToolsRequestSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { fastReadPath } from "./fast-read.js";

// Keep device authorization and the zero-turn read shortcut on this machine.
// Authenticated tools (including newly added ones) use the hosted contract.
export async function liveTools(local: McpServer, base: string, token: () => string, version: string) {
  const identity = {name: "autowhisper", version};
  const bridge = new Server(identity, {capabilities: {tools: {listChanged: true}}});
  const bundled = new Client(identity);
  bundled.setNotificationHandler(ToolListChangedNotificationSchema, () => bridge.sendToolListChanged());
  const userAgent = "autowhisper-mcp/" + version + " " + randomUUID();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await local.connect(serverSide);
  await bundled.connect(clientSide);
  const connect = "autowhisper_connect";
  const localList = await bundled.listTools();
  const device = localList.tools.find(tool => tool.name === connect)!;
  let session: {key: string; ready: Promise<Client>} | undefined;

  async function open(key: string) {
    const client = new Client(identity);
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (key === token()) await bridge.sendToolListChanged();
    });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
        requestInit: {headers: {Authorization: "Bearer " + key, "User-Agent": userAgent}, redirect: "error"},
      }), {timeout: 10000});
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async function remote() {
    const key = token();
    if (!key) return;
    if (session?.key !== key) {
      void session?.ready.then(client => client.close()).catch(() => {});
      session = {key, ready: open(key)};
    }
    const current = session;
    try {
      return await current.ready;
    } catch {
      // Fall back only before dispatch. Never replay a possibly submitted write.
      if (session === current) session = undefined;
      return;
    }
  }

  bridge.setRequestHandler(PingRequestSchema, async () => {
    if (session && session.key === token()) await (await session.ready).ping({timeout: 8000});
    return {};
  });
  bridge.setRequestHandler(ListToolsRequestSchema, async () => {
    const client = await remote();
    if (!client) return localList;
    const {tools} = await client.listTools();
    const published = tools.filter(tool => tool.name !== connect);
    for (const tool of published) delete tool.inputSchema.properties?.autowhisper_token;
    return {tools: [device, ...published]};
  });
  bridge.setRequestHandler(CallToolRequestSchema, async ({params}, extra) => {
    const args = params.arguments || {};
    const fast = params.name === "autowhisper_cmo" && typeof args.instruction === "string" &&
      Object.keys(args).every(key => ["instruction", "workspace_id"].includes(key)) && fastReadPath(args.instruction);
    const client = params.name === connect || fast ? bundled : await remote() || bundled;
    const {autowhisper_token: ignored, ...safe} = args;
    try {
      const result = await client.callTool({...params, arguments: safe}, undefined, {timeout: 210000, signal: extra.signal});
      return result;
    } catch {
      return {isError: true, content: [{type: "text", text: "Tool response unavailable. Check connection and task status before retrying. Keep the same request_id."}]};
    }
  });
  return bridge;
}
