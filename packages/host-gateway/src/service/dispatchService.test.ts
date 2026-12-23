import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { expect, it, type TestContext } from "vite-plus/test";

import type { WaitingOn } from "../taskStore.ts";
import { PairedUser } from "../testkit/pairedUser.ts";
import { ServiceRun, TestAgent, visit } from "../testkit/serviceRun.ts";
import { T3Host } from "../testkit/t3Host.ts";
import type { ComputerView, TaskView } from "./computers.ts";

/** `recording` names what the replay agent plays back. */
const replayed = (id: string, recording: string) => ({
  id,
  message: `Please do ${id}.`,
  model: { instanceId: "replay", model: recording },
});

/** Cleans up through the context, because a test that times out never leaves its `await using`. */
async function start({ onTestFinished }: TestContext) {
  const host = await T3Host.create();
  onTestFinished(() => host[Symbol.asyncDispose]());
  const agent = await TestAgent.start();
  onTestFinished(() => agent[Symbol.asyncDispose]());
  const service = await ServiceRun.create(host.file("service.db"), agent);
  onTestFinished(() => service[Symbol.asyncDispose]());
  await service.boot();
  return { host, agent, service };
}

const firstOptions = (waitingOn: WaitingOn) => {
  if (waitingOn.kind !== "answer") throw new Error("The agent asked for permission instead.");
  const answers = waitingOn.questions.map(({ id, options }) => [id, options[0]?.label]);
  return { key: waitingOn.key, answers: Object.fromEntries(answers) as Record<string, string> };
};

const threadOf = ({ link = "" }: TaskView) =>
  decodeURIComponent(new URL(link).pathname.split("/").at(-1) ?? "");

it.concurrent("takes a task from the agent to its user's computer and brings back all that comes of it", async (context) => {
  const { host, agent, service } = await start(context);
  await host.boot();
  await service.connect(host, "ann");
  expect((await agent.noticed("computer.connected")).computer.status).toBe("online");

  // Asked twice, as when the reply to the first was lost.
  await service.call("ann", "POST", "/tasks", replayed("plan", "question"));
  await service.call("ann", "POST", "/tasks", replayed("plan", "question"));
  const question = await agent.noticed("task.waiting", "plan");
  await service.call("ann", "POST", "/tasks/plan/answers", firstOptions(question.waitingOn));
  expect((await agent.noticed("task.finished", "plan")).task).toMatchObject({
    status: "completed",
    reply: "plan questions fixture complete",
  });

  await service.call("ann", "POST", "/tasks", replayed("write", "approval"));
  const permission = await agent.noticed("task.waiting", "write");
  expect(permission.waitingOn).toMatchObject({
    kind: "approval",
    request: expect.stringContaining("> .codex-probe-write-action.txt"),
  });
  const user = await PairedUser.pair(host);
  await user.respond(threadOf(permission.task), { decision: "accept" });
  expect((await agent.noticed("task.finished", "write")).task.status).toBe("completed");

  expect(agent.notices.map(({ type }) => type)).toEqual([
    "computer.connected",
    "task.waiting",
    "task.finished",
    "task.waiting",
    "task.finished",
  ]);
});

it.concurrent("loses no result while the service is down or the agent is away, and keeps their order", async (context) => {
  const { host, agent, service } = await start(context);
  await host.boot();
  await service.connect(host, "ann");
  await service.call("ann", "POST", "/tasks", replayed("write", "approval"));
  await service.call("ann", "POST", "/tasks", replayed("plan", "question"));
  const write = await agent.noticed("task.waiting", "write");
  const plan = await agent.noticed("task.waiting", "plan");

  agent.isAway = true;
  const user = await PairedUser.pair(host);
  await user.respond(threadOf(write.task), { decision: "accept" });
  await agent.missed(1);
  await service.crash();
  const { answers } = firstOptions(plan.waitingOn);
  // Answered in T3 Code itself. `--wait` returns once the agent is done.
  await host.t3("thread", "send", threadOf(plan.task), String(Object.values(answers)[0]), "--wait");
  await service.boot();
  await agent.missed(2);
  agent.isAway = false;

  await agent.noticed("task.finished", "plan");
  expect(agent.notices.slice(3)).toMatchObject([
    { type: "task.finished", task: { id: "write", status: "completed" } },
    { type: "task.finished", task: { id: "plan", reply: "plan questions fixture complete" } },
  ]);
});

it.concurrent("keeps a user's computers and tasks from everyone else", async (context) => {
  const { host, agent, service } = await start(context);
  await host.boot();
  const computer = await service.connect(host, "ann");
  await service.call("ann", "POST", "/tasks", replayed("plan", "question"));
  const { waitingOn } = await agent.noticed("task.waiting");

  expect(await service.call("bob", "GET", "/computers")).toEqual({ computers: [] });
  expect(await service.call("bob", "GET", "/tasks")).toEqual({ tasks: [] });
  const task = { ...replayed("mine", "question"), computerId: computer.id };
  const attempts: ReadonlyArray<[method: string, path: string, body?: object]> = [
    ["DELETE", `/computers/${computer.id}`],
    ["POST", "/tasks", task],
    ["GET", "/tasks/plan"],
    ["POST", "/tasks/plan/messages", { message: "Hello" }],
    ["POST", "/tasks/plan/answers", firstOptions(waitingOn)],
    ["POST", "/tasks/plan/stop"],
  ];
  for (const attempt of attempts) {
    expect(await service.refusal("bob", ...attempt)).toBe("404 not_found");
  }
  const wrongKey = "x".repeat(40);
  expect(await service.refusal("ann", "GET", "/tasks", undefined, wrongKey)).toBe(
    "401 unauthorized",
  );
  expect(await service.call("ann", "GET", "/tasks/plan")).toMatchObject({
    status: "waiting_answer",
  });
});

it.concurrent("works only under a Supervised sign-in, and goes on after its user made a new one", async (context) => {
  const { host, agent, service } = await start(context);
  await host.boot();
  const { connectUrl } = await service.call<ComputerView>("ann", "POST", "/computers", {
    url: host.mcpUrl,
    accountName: "Ann",
  });
  const signIns = async () => {
    const sessions = await host.t3("auth", "session", "list", "--json");
    return (JSON.parse(sessions) as ReadonlyArray<{ sessionId: string; subject: string }>).filter(
      ({ subject }) => subject === "mcp-client",
    );
  };
  for (const access of ["read-only", "auto"]) {
    const page = await visit(connectUrl, (approval) => host.approveSignIn(approval, access));
    expect(page).toBe("Pick Supervised");
  }
  expect(await signIns()).toEqual([]);

  await visit(connectUrl, (approval) => host.approveSignIn(approval));
  await service.call("ann", "POST", "/tasks", replayed("plan", "question"));
  const { waitingOn } = await agent.noticed("task.waiting");
  const [signIn] = await signIns();
  await host.t3("auth", "session", "revoke", String(signIn?.sessionId));
  const { computer } = await agent.noticed("computer.sign_in_required");
  const answer = firstOptions(waitingOn);
  expect(await service.refusal("ann", "POST", "/tasks/plan/answers", answer)).toBe(
    "409 sign_in_required",
  );

  agent.notices.length = 0;
  await visit(computer.connectUrl, (approval) => host.approveSignIn(approval));
  await agent.noticed("computer.connected");
  await service.call("ann", "POST", "/tasks/plan/answers", answer);
  expect((await agent.noticed("task.finished")).task.status).toBe("completed");
});

it.concurrent("visits no address but the one of the computer", async (context) => {
  const { service } = await start(context);
  const listen = async (listener: NodeHttp.RequestListener) => {
    const server = NodeHttp.createServer(listener).listen(0, "127.0.0.1");
    context.onTestFinished(() => void server.close());
    await NodeEvents.EventEmitter.once(server, "listening");
    return `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  };
  const visited: Array<string | undefined> = [];
  const internal = await listen((request, response) => {
    visited.push(request.url);
    response.end("{}");
  });
  const traps = [
    await listen((_, response) => void response.writeHead(302, { location: internal }).end()),
    await listen((request, response) => {
      const resource = `http://${request.headers.host}/mcp`;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ resource, authorization_servers: [internal] }));
    }),
  ];
  for (const url of traps) {
    const { connectUrl } = await service.call<ComputerView>("ann", "POST", "/computers", {
      url,
      accountName: "Ann",
    });
    const page = await visit(connectUrl, () => Promise.reject(new Error("There is no sign-in.")));
    expect(page).toBe("Your computer cannot be reached");
  }
  expect(visited).toEqual([]);

  const add = (url: string) =>
    service.refusal("ann", "POST", "/computers", { url, accountName: "Ann" });
  expect(await add("http://localhost:3773/mcp")).toBe("422 turn_on_t3_connect");
  expect(await add("https://127.0.0.1.example.com/mcp")).toBe("422 not_t3_connect");
});
