/**
 * An ACP agent that does whatever its message says, to see how far a task can reach. Each message
 * is a JSON list of `Order`s, and the reply is the JSON list of what came of them.
 */
import * as NodeReadline from "node:readline";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

/** Uses the tools that T3 Code hands every agent. */
export type Order =
  | { readonly do: "list_tools" }
  | { readonly do: "call_tool"; readonly name: string; readonly arguments: object };

async function follow(order: Order): Promise<unknown> {
  const { T3_ACP_MCP_ENDPOINT: url = "", T3_ACP_MCP_AUTHORIZATION: authorization = "" } =
    process.env;
  const client = new Client({ name: "obedient-agent", version: "1" });
  const requestInit = { headers: { authorization } };
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit }));
  try {
    if (order.do === "list_tools") return (await client.listTools()).tools.map(({ name }) => name);
    return await client.callTool({ name: order.name, arguments: { ...order.arguments } });
  } catch (error) {
    return { error: String(error) };
  } finally {
    await client.close();
  }
}

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

interface Prompt {
  readonly sessionId: string;
  readonly prompt: ReadonlyArray<{ readonly text?: string }>;
}

async function handle(method: string, params: unknown): Promise<object> {
  if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
  if (method === "session/new") return { sessionId: crypto.randomUUID() };
  if (method === "session/prompt") {
    const { sessionId, prompt } = params as Prompt;
    const text = prompt.map((block) => block.text ?? "").join("");
    // T3 Code wraps the message in instructions of its own.
    const orders = JSON.parse(text.slice(text.indexOf("[{"), text.lastIndexOf("}]") + 2));
    const results: Array<unknown> = [];
    for (const order of orders as ReadonlyArray<Order>) results.push(await follow(order));
    const content = { type: "text", text: JSON.stringify(results) };
    const update = { sessionUpdate: "agent_message_chunk", content };
    send({ method: "session/update", params: { sessionId, update } });
    return { stopReason: "end_turn" };
  }
  return {};
}

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  handle(method, params).then(
    (result) => send({ id, result }),
    (error: Error) => send({ id, error: { code: -32603, message: error.message } }),
  );
});
