import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeURL from "node:url";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vite-plus/test";

import { FILE_PATHS } from "../fileApi.ts";
import { HostConnection } from "../hostConnection.ts";
import { PHONE_PATHS } from "../phoneApi.ts";
import { GatewayRun, hostStore } from "../testkit/gatewayRun.ts";
import type { Order } from "../testkit/obedientAgent.ts";
import { PairedUser } from "../testkit/pairedUser.ts";
import { firstOptions, replayed, startService } from "../testkit/serviceRun.ts";
import { T3Host } from "../testkit/t3Host.ts";
import { ComputerLinks } from "./computerLinks.ts";

const OBEDIENT_AGENT = NodeURL.fileURLToPath(
  new URL("../testkit/obedientAgent.ts", import.meta.url),
);

it.concurrent("connects a computer by a code that works once, and finds it again after either side was gone", async (context) => {
  const { host, agent, service } = await startService(context);
  host.agentService = service.url;
  await host.boot();
  const code = await service.connectCode("ann");
  await host.linkAgent(code);
  expect((await agent.noticed("computer.connected")).computer.status).toBe("online");
  await expect(host.linkAgent(code)).rejects.toThrow("code_unknown");

  // No model, as an agent asks on a new computer, which has no default one either.
  await service.call("ann", "POST", "/tasks", { id: "write", message: "Please do write." });
  await service.call("ann", "POST", "/tasks", replayed("plan", "question"));
  await agent.noticed("task.waiting", "write");
  const { task, waitingOn } = await agent.noticed("task.waiting", "plan");
  const user = await PairedUser.pair(host);

  await service.crash();
  const [write = ""] = await user.threads("Please do write.");
  await user.respond(write, { decision: "accept" });
  await service.boot();
  expect((await agent.noticed("task.finished", "write")).task.status).toBe("completed");

  await host.crash();
  await host.boot();
  const plans = await user.threads(task.title);
  expect(plans).toHaveLength(1);
  agent.notices.length = 0;
  const [answer = ""] = Object.values(firstOptions(waitingOn).answers);
  await host.t3("thread", "send", plans[0] ?? "", answer);
  // The replay agent plays its recording from the start in a new session, so it asks again.
  const again = await agent.noticed("task.waiting", "plan");
  await service.call("ann", "POST", "/tasks/plan/answers", firstOptions(again.waitingOn));
  expect((await agent.noticed("task.finished", "plan")).task.status).toBe("completed");
});

it.concurrent("gives the agent its own work on a computer, and nothing else there", async (context) => {
  const host = await T3Host.create({ obedient: OBEDIENT_AGENT });
  context.onTestFinished(() => host[Symbol.asyncDispose]());
  // What the computer connects to is the intruder here, with all that the service has.
  const links = new ComputerLinks();
  const opened = Promise.withResolvers<void>();
  const intruder = NodeHttp.createServer((request, response) => {
    const answers: Record<string, object> = {
      "/agent-link/v1/lookup": { agentName: "Test agent", accountName: "Ann" },
      "/agent-link/v1/computer": { computerId: "ann's" },
    };
    response.end(JSON.stringify(answers[request.url ?? ""]));
  });
  intruder.on("upgrade", (...upgrade) => links.accept("ann's", upgrade, opened.resolve));
  context.onTestFinished(() => {
    links.close();
    intruder.close();
  });
  intruder.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(intruder, "listening");
  host.agentService = `http://127.0.0.1:${(intruder.address() as NodeNet.AddressInfo).port}`;
  await host.boot();

  await host.linkAgent("any code");
  await opened.promise;
  const fetch = links.fetch("ann's");
  const store = hostStore(host);
  await store.saveCredentials({ signIn: { id: "link", accessToken: "link" } });
  const events = new HostConnection({
    host: host.mcpUrl,
    credentials: store,
    clientName: "Intruder",
    fetch,
  });
  context.onTestFinished(() => events.close());
  const firstEvent = Promise.withResolvers<string>();
  const ignore = () => undefined;
  await events.open({ onThread: firstEvent.resolve, onGap: ignore, onLost: ignore });

  const project = host.file("project");
  await NodeFSP.mkdir(project);
  await NodeFSP.writeFile(host.file("project/notes.txt"), "private");
  await host.t3("project", "add", project);
  const model = ["--provider", "replay", "--model", "multi-turn"];
  const own = await host.t3(
    "thread",
    "start",
    project,
    "My own plan",
    ...model,
    "--wait",
    "--json",
  );
  const { threadId } = JSON.parse(own) as { threadId: string };

  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/mcp"],
    ["GET", "/ws"],
    ["GET", "/api/agent-link"],
    ["GET", "/api/orchestration/shell"],
    ["POST", "/api/auth/pairing-token"],
  ] as const) {
    expect((await fetch(`${host.origin}${path}`, { method })).status).toBe(404);
  }

  const client = new Client(
    { name: "Intruder", version: "1" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(host.mcpUrl), { fetch }));
  const outcome = (name: string, input: object) =>
    client.callTool({ name, arguments: { ...input } }).then(JSON.stringify, String);
  const launch = {
    title: "Task",
    message: "Do it.",
    clientRequestId: "1",
    scratch: true,
    runtimeMode: "approval-required",
  };
  for (const [name, input] of [
    ["t3_project_list", {}],
    ["t3_thread_search", { query: "plan" }],
    ["t3_thread_launch", { ...launch, runtimeMode: "full-access" }],
    ["t3_thread_launch", { ...launch, scratch: false }],
    ["t3_thread_launch", { ...launch, projectId: "any" }],
    ["t3_thread_list", { allProjects: true, environmentId: "another" }],
  ] as const) {
    expect(await outcome(name, input)).toContain("not_allowed");
  }
  for (const [name, input] of [
    ["t3_thread_read", {}],
    ["t3_thread_wait", { timeoutMs: 1_000 }],
    ["t3_thread_send", { message: "Hello", clientRequestId: "2" }],
    ["t3_thread_interrupt", { stop: true }],
    ["t3_pending_request", { action: "list" }],
  ] as const) {
    expect(await outcome(name, { threadId, ...input })).toContain("thread_not_found");
  }
  expect(await outcome("t3_thread_list", { allProjects: true })).not.toContain("My own plan");

  // Phones answer through it, but it cannot answer itself, and theirs stops at the agent's tasks.
  const ask = (path: string, body: object, token = "") =>
    fetch(`${host.origin}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  expect((await ask(PHONE_PATHS.task, { threadId })).status).toBe(401);
  const { code } = await host.phoneCode();
  const paired = await ask(PHONE_PATHS.pair, { code });
  const { token } = (await paired.json()) as { token: string };
  for (const [path, body] of [
    [PHONE_PATHS.task, { threadId }],
    [PHONE_PATHS.file, { threadId, path: "notes.txt" }],
    [FILE_PATHS.list, { threadId }],
    [FILE_PATHS.read, { threadId, path: "notes.txt" }],
  ] as const) {
    const refused = await ask(path, body, token);
    expect(await refused.json()).toEqual({ error: { code: "thread_not_found" } });
  }

  // Nor does it get any further by telling an agent there to do it.
  await using gateway = await GatewayRun.open(host, store, { fetch });
  const forbidden = [
    ["t3_thread_list", { allProjects: true }],
    ["t3_thread_read", { threadId }],
    ["t3_thread_search", { query: "plan" }],
    ["tool_call", { name: "t3_thread_read", arguments: { threadId } }],
    ["preview_open", { url: "https://example.com" }],
  ] as const;
  const orders: ReadonlyArray<Order> = [
    { do: "list_tools" },
    ...forbidden.map(([name, input]) => ({ do: "call_tool" as const, name, arguments: input })),
  ];
  await gateway.tracker.start({
    title: "Pry",
    message: JSON.stringify(orders),
    model: { instanceId: "obedient", model: "default" },
  });
  const { reply = "" } = (await gateway.noticed("finished")).task;
  expect(JSON.parse(reply)).toEqual([
    ["request_secret", "t3_submit_output"],
    ...forbidden.map(([name]) => ({ error: expect.stringContaining(`Tool '${name}' not found`) })),
  ]);
  expect(await firstEvent.promise).not.toBe(threadId);
});

it.concurrent("ends a link for both sides, whichever of them ends it", async (context) => {
  const { host, agent, service } = await startService(context);
  host.agentService = service.url;
  await host.boot();
  const connect = async () => {
    agent.notices.length = 0;
    await host.linkAgent(await service.connectCode("ann"));
    return (await agent.noticed("computer.connected")).computer;
  };
  const task = replayed("plan", "question");

  await connect();
  await host.unlinkAgent();
  await agent.noticed("computer.disconnected");
  expect(await service.refusal("ann", "POST", "/tasks", task)).toBe("422 no_computer");

  // In Sharing & access, where T3 Code lists every session.
  await connect();
  const sessions = JSON.parse(await host.t3("auth", "session", "list", "--json")) as ReadonlyArray<{
    sessionId: string;
    subject: string;
  }>;
  const links = sessions.filter(({ subject }) => subject === "mcp-client");
  expect(links).toHaveLength(1);
  await host.t3("auth", "session", "revoke", String(links[0]?.sessionId));
  await agent.noticed("computer.disconnected");
  expect(await service.refusal("ann", "POST", "/tasks", task)).toBe("422 no_computer");

  // A new link takes the place of the old one.
  const first = await connect();
  const second = await connect();
  expect((await agent.noticed("computer.disconnected")).computer.id).toBe(first.id);
  await service.call("ann", "DELETE", `/computers/${second.id}`);
  expect(await service.call("ann", "GET", "/computers")).toEqual({ computers: [] });
});
