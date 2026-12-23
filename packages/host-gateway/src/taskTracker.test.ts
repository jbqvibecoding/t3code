import { expect, it, type TestContext } from "vite-plus/test";

import type { Answers, Question } from "./hostConnection.ts";
import type { WaitingOn } from "./taskStore.ts";
import { GatewayRun, hostStore, signIn } from "./testkit/gatewayRun.ts";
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

async function signedInStore(host: T3Host) {
  const store = hostStore(host);
  await signIn(host, store);
  return store;
}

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
