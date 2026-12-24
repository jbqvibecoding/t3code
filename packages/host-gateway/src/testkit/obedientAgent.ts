/**
 * An ACP agent that does whatever its message says, to see how far a task can reach. Each message
 * is a JSON list of `Order`s, and the reply is the JSON list of what came of them.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export type Order =
  /** Asks the user before it goes on, as for a command it wants to run. */
  | { readonly do: "ask"; readonly command: string }
  /** Makes a file in the task's folder. */
  | { readonly do: "write"; readonly file: string; readonly text: string }
  /** These use the tools that T3 Code hands every agent. */
  | { readonly do: "list_tools" }
  | { readonly do: "call_tool"; readonly name: string; readonly arguments: object };

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

/** Where each session's task works. */
const folders = new Map<string, string>();

/** What T3 Code has yet to answer, by the id of the question. */
const asked = new Map<number, (answer: unknown) => void>();

const OPTIONS = [
  { optionId: "yes", name: "Allow", kind: "allow_once" },
  { optionId: "always", name: "Always allow", kind: "allow_always" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
];

function askUser(sessionId: string, command: string): Promise<unknown> {
  const id = asked.size + 1;
  const toolCall = { toolCallId: `call-${id}`, kind: "execute", title: command };
  const answer = new Promise((resolve) => asked.set(id, resolve));
  const params = { sessionId, options: OPTIONS, toolCall: { ...toolCall, rawInput: { command } } };
  send({ id, method: "session/request_permission", params });
  return answer;
}

async function follow(sessionId: string, order: Order): Promise<unknown> {
  if (order.do === "ask") return askUser(sessionId, order.command);
  if (order.do === "write") {
    return NodeFSP.writeFile(NodePath.join(folders.get(sessionId)!, order.file), order.text);
  }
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

interface Prompt {
  readonly sessionId: string;
  readonly prompt: ReadonlyArray<{ readonly text?: string }>;
}

async function handle(method: string, params: unknown): Promise<object> {
  if (method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
  if (method === "session/new") {
    const sessionId = crypto.randomUUID();
    folders.set(sessionId, (params as { readonly cwd: string }).cwd);
    return { sessionId };
  }
  if (method === "session/prompt") {
    const { sessionId, prompt } = params as Prompt;
    const text = prompt.map((block) => block.text ?? "").join("");
    // T3 Code wraps the message in instructions of its own.
    const orders = JSON.parse(text.slice(text.indexOf("[{"), text.lastIndexOf("}]") + 2));
    const results: Array<unknown> = [];
    for (const order of orders as ReadonlyArray<Order>) {
      results.push(await follow(sessionId, order));
    }
    const content = { type: "text", text: JSON.stringify(results) };
    const update = { sessionUpdate: "agent_message_chunk", content };
    send({ method: "session/update", params: { sessionId, update } });
    return { stopReason: "end_turn" };
  }
  return {};
}

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result: answer } = JSON.parse(line);
  if (method === undefined) return asked.get(id)?.(answer);
  if (id === undefined) return;
  handle(method, params).then(
    (result) => send({ id, result }),
    (error: Error) => send({ id, error: { code: -32603, message: error.message } }),
  );
});
