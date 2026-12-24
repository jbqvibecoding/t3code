import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import { expect, it, type TestContext } from "vite-plus/test";

import type { Order } from "../testkit/obedientAgent.ts";
import { PhoneBrowser } from "../testkit/phoneBrowser.ts";
import { startService } from "../testkit/serviceRun.ts";
import { T3Host } from "../testkit/t3Host.ts";

const OBEDIENT_AGENT = NodeURL.fileURLToPath(
  new URL("../testkit/obedientAgent.ts", import.meta.url),
);

/** Ann's computer, connected and at work on `orders`. */
async function atWork(context: TestContext, orders: ReadonlyArray<Order>) {
  const { host, agent, service } = await startService(context, { obedient: OBEDIENT_AGENT });
  host.agentService = service.url;
  await host.boot();
  await host.linkAgent(await service.connectCode("ann"));
  await agent.noticed("computer.connected");
  await service.call("ann", "POST", "/tasks", {
    id: "work",
    message: JSON.stringify(orders),
    model: { instanceId: "obedient", model: "default" },
  });
  const { task, waitingOn } = await agent.noticed("task.waiting", "work");
  return { host, agent, service, link: task.link ?? "", waitingOn };
}

it.concurrent("takes an approval only from a phone that was paired at that very computer", async (context) => {
  const other = await T3Host.create();
  context.onTestFinished(() => other[Symbol.asyncDispose]());
  const { host, agent, service, link, waitingOn } = await atWork(context, [
    { do: "ask", command: "echo first" },
    // How agents write that they leave something out.
    { do: "ask", command: "echo second && ..." },
  ]);
  other.agentService = service.url;
  await other.boot();
  await other.linkAgent(await service.connectCode("bob"));

  const shown = await host.phoneCode();
  const phone = new PhoneBrowser(service.url);
  expect((await phone.pair(shown)).status).toBe(303);
  const page = await phone.open(link);
  expect(page.text).toContain("echo first");

  const stranger = new PhoneBrowser(service.url);
  expect((await stranger.pair(shown)).status).toBe(404);
  const bobsPhone = new PhoneBrowser(service.url);
  expect((await bobsPhone.pair(await other.phoneCode())).status).toBe(303);
  for (const intruder of [stranger, bobsPhone]) {
    const refused = await intruder.open(link);
    expect(refused.status).toBe(401);
    expect(refused.text).not.toContain("echo first");
    expect((await intruder.decide(link, page.request, "accept")).status).toBe(401);
  }
  // Nor can the agent do it, for all that it can do about its tasks.
  const { key } = waitingOn;
  const accept = { request: page.request, decision: "accept" };
  for (const [path, body, refusal] of [
    ["/tasks/work/answers", { key, answers: { decision: "accept" } }, "409 not_now"],
    ["/tasks/work/approvals", accept, "404 not_found"],
  ] as const) {
    expect(await service.refusal("ann", "POST", path, body)).toBe(refusal);
  }
  const fromElsewhere = await phone.decide(link, page.request, "accept", "https://example.com");
  expect(fromElsewhere.status).toBe(403);
  expect((await phone.open(link)).request).toBe(page.request);

  agent.notices.length = 0;
  expect((await phone.decide(link, page.request, "accept")).next).not.toContain("missed");
  await agent.noticed("task.waiting", "work");
  const second = await phone.open(link);
  expect(second.text).toContain("echo second");
  expect(second.text).not.toContain('value="accept"');
  expect((await phone.decide(link, second.request, "accept")).next).toContain("missed");
  await phone.decide(link, second.request, "decline");
  const { reply = "" } = (await agent.noticed("task.finished", "work")).task;
  expect(JSON.parse(reply)).toMatchObject([
    { outcome: { optionId: "yes" } },
    { outcome: { optionId: "no" } },
  ]);
});

it.concurrent("hands a secret to the computer and nobody else, until the phone is removed", async (context) => {
  const ask = {
    clientRequestId: "1",
    label: "Mail password",
    reason: "To read your mail.",
    delivery: "file",
  };
  const { host, agent, service, link, waitingOn } = await atWork(context, [
    { do: "call_tool", name: "request_secret", arguments: ask },
    { do: "ask", command: "echo done" },
  ]);
  expect(waitingOn).toMatchObject({
    kind: "secret",
    request: expect.stringContaining("Mail password"),
  });
  const phone = new PhoneBrowser(service.url);
  await phone.pair(await host.phoneCode());
  const secret = "correct horse battery staple";
  agent.notices.length = 0;
  await phone.fillIn(link, (await phone.open(link)).request, secret);
  await agent.noticed("task.waiting", "work");
  const { request } = await phone.open(link);

  const sessions = JSON.parse(await host.t3("auth", "session", "list", "--json")) as ReadonlyArray<{
    sessionId: string;
    subject: string;
    scopes: ReadonlyArray<string>;
  }>;
  const phones = sessions.filter(({ subject }) => subject.startsWith("agent-link-phone:"));
  // It opens nothing else in T3 Code.
  expect(phones).toMatchObject([{ scopes: [] }]);
  await host.t3("auth", "session", "revoke", String(phones[0]?.sessionId));
  expect((await phone.decide(link, request, "accept")).status).toBe(401);

  await phone.pair(await host.phoneCode());
  await phone.decide(link, request, "accept");
  const { reply = "" } = (await agent.noticed("task.finished", "work")).task;
  const [given] = JSON.parse(reply) as [{ structuredContent: { status: string; file: string } }];
  expect(await NodeFSP.readFile(given.structuredContent.file, "utf8")).toBe(secret);
  for (const seen of [reply, JSON.stringify(agent.notices)]) expect(seen).not.toContain(secret);

  await host.unlinkAgent();
  expect((await phone.open(link)).status).not.toBe(200);
});
