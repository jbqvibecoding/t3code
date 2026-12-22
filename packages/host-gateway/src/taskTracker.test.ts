import { expect, it, type TestContext } from "vite-plus/test";

import type { Answers, Question } from "./hostConnection.ts";
import { FileStore, type WaitingOn } from "./taskStore.ts";
import { GatewayRun, signIn } from "./testkit/gatewayRun.ts";
import { PairedUser } from "./testkit/pairedUser.ts";
import { T3Host } from "./testkit/t3Host.ts";

/** `recording` names what the replay agent plays back. */
const replayed = (title: string, recording: string) => ({
  title,
  message: "Please do it.",
  model: { instanceId: "replay", model: recording },
});

const firstOptions = (questions: ReadonlyArray<Question>): Answers =>
  Object.fromEntries(questions.map(({ id, options }) => [id, options[0]?.label ?? "Yes"]));

async function answer(gateway: GatewayRun, taskId: string, waitingOn: WaitingOn): Promise<void> {
  if (waitingOn.kind !== "answer") throw new Error("The agent asked for permission instead.");
  await gateway.tracker.answer(taskId, waitingOn.key, firstOptions(waitingOn.questions));
}

/** A test that times out never leaves its `await using`, and a host left running holds up vitest. */
async function startHost({ onTestFinished }: TestContext): Promise<T3Host> {
  const host = await T3Host.create();
  onTestFinished(() => host[Symbol.asyncDispose]());
  await host.boot();
  return host;
}

async function signedInStore(host: T3Host): Promise<FileStore> {
  const store = new FileStore(host.file("gateway.json"));
  await signIn(host, store);
  return store;
}

it.concurrent("tells the user once what the agent asks, and goes on when they approve it", async (context) => {
  const host = await startHost(context);
  await using gateway = await GatewayRun.open(host, await signedInStore(host));
  await gateway.tracker.start(replayed("Write a file", "approval"));

  const { task, waitingOn } = await gateway.noticed("waiting");
  expect(waitingOn).toMatchObject({
    kind: "approval",
    request: expect.stringContaining("> .codex-probe-write-action.txt"),
  });
  // A host repeats a webhook it got no reply to, and a gateway that reconnects reads again.
  for (const webhook of gateway.webhooks) await gateway.deliver(webhook);
  await gateway.tracker.open();

  const user = await PairedUser.pair(host);
  await user.respond(task.threadId ?? "", { decision: "accept" });

  expect((await gateway.noticed("finished")).task.status).toBe("completed");
  await gateway.tracker.close();
  expect(gateway.notices.map((notice) => notice.kind)).toEqual(["waiting", "finished"]);
});

it.concurrent("finds the result of a task that finished while the gateway was down", async (context) => {
  const host = await startHost(context);
  const store = await signedInStore(host);
  const before = await GatewayRun.open(host, store);
  await before.tracker.start(replayed("Plan a trip", "question"));
  const { task, waitingOn } = await before.noticed("waiting");
  await before[Symbol.asyncDispose]();

  if (waitingOn.kind !== "answer") throw new Error("The agent asked for permission instead.");
  const [question] = waitingOn.questions;
  // Answered in T3 Code itself. `--wait` returns once the agent is done.
  await host.t3("thread", "send", task.threadId ?? "", question?.options[0]?.label ?? "", "--wait");

  await using after = await GatewayRun.open(host, store);
  expect((await after.noticed("finished")).task).toMatchObject({
    status: "completed",
    reply: "plan questions fixture complete",
  });
});

it.concurrent("keeps a question answerable when the host crashes while it is open", async (context) => {
  const host = await startHost(context);
  await using gateway = await GatewayRun.open(host, await signedInStore(host));
  await gateway.tracker.start(replayed("Pick a color", "question"));
  const asked = await gateway.noticed("waiting");

  await host.crash();
  await host.boot();
  await gateway.tracker.open();
  await answer(gateway, asked.task.id, asked.waitingOn);
  // The replay agent plays its recording from the start in a new session, so it asks again.
  await answer(gateway, asked.task.id, (await gateway.noticed("waiting", 2)).waitingOn);

  expect((await gateway.noticed("finished")).task.status).toBe("completed");
  expect(await gateway.threadCount("Pick a color")).toBe(1);
});

it.concurrent("starts a task once when the reply to its launch is lost", async (context) => {
  const host = await startHost(context);
  const store = await signedInStore(host);
  const launched = Promise.withResolvers<void>();
  const before = await GatewayRun.open(host, store, {
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (!String(init?.body).includes("t3_thread_launch")) return response;
      if (!(await response.clone().text()).includes("threadId")) return response;
      launched.resolve();
      throw new TypeError("terminated");
    },
  });
  await before.tracker.start(replayed("Book a table", "multi-turn"));
  await launched.promise;
  await before[Symbol.asyncDispose]();

  // A host recognises a repeated launch only within one sign-in.
  await signIn(host, store);
  await using after = await GatewayRun.open(host, store);
  expect((await after.noticed("finished")).task.status).toBe("completed");
  expect(await after.threadCount("Book a table")).toBe(1);
});
