import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";
import * as NodeURL from "node:url";

import { Webhook } from "standardwebhooks";
import type { TestContext } from "vite-plus/test";

import type { ComputerView, ConnectLink } from "../service/computers.ts";
import type { Notice } from "../service/noticeDelivery.ts";
import type { WaitingOn } from "../taskStore.ts";
import { freePort, T3Host } from "./t3Host.ts";

const BIN = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
const API_KEY = "test-key-".padEnd(40, "0");
const CALLBACK_SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;

type NoticeOf<Type extends Notice["type"]> = Notice & { readonly type: Type };

/** The agent that the service works for. It checks callbacks with the library the README names. */
class TestAgent implements AsyncDisposable {
  /** Turns callbacks away, as while it is being updated. */
  isAway = false;
  readonly notices: Array<Notice> = [];
  readonly turnedAway: Array<Notice> = [];
  readonly #changes = new NodeEvents.EventEmitter();
  readonly #receiver: NodeHttp.Server;

  private constructor() {
    this.#receiver = NodeHttp.createServer(async (request, response) => {
      const body = await NodeStreamConsumers.text(request);
      const headers = request.headers as Record<string, string>;
      const notice = new Webhook(CALLBACK_SECRET).verify(body, headers) as Notice;
      (this.isAway ? this.turnedAway : this.notices).push(notice);
      response.writeHead(this.isAway ? 503 : 204).end();
      this.#changes.emit("change");
    });
  }

  static async start(): Promise<TestAgent> {
    const agent = new TestAgent();
    agent.#receiver.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(agent.#receiver, "listening");
    return agent;
  }

  get callbackUrl(): string {
    return `http://127.0.0.1:${(this.#receiver.address() as NodeNet.AddressInfo).port}/notices`;
  }

  /** The first notice of a type about a task, or about any, once the agent has it. */
  async noticed<Type extends Notice["type"]>(type: Type, taskId?: string): Promise<NoticeOf<Type>> {
    for (;;) {
      const found = this.notices.find(
        (notice): notice is NoticeOf<Type> =>
          notice.type === type &&
          (taskId === undefined || ("task" in notice && notice.task.id === taskId)),
      );
      if (found !== undefined) return found;
      await NodeEvents.EventEmitter.once(this.#changes, "change");
    }
  }

  /** Once it turned away this many callbacks. */
  async missed(count: number): Promise<void> {
    while (this.turnedAway.length < count) {
      await NodeEvents.EventEmitter.once(this.#changes, "change");
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#receiver.close();
    this.#receiver.closeAllConnections();
  }
}

/** The service as a process of its own, reached only over HTTP. */
class ServiceRun implements AsyncDisposable {
  readonly url: string;
  readonly #environment: NodeJS.ProcessEnv;
  #process: NodeChildProcess.ChildProcess | undefined;

  private constructor(database: string, agent: TestAgent, port: number) {
    this.url = `http://127.0.0.1:${port}`;
    this.#environment = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      PUBLIC_URL: this.url,
      PORT: String(port),
      AGENT_NAME: "Test agent",
      API_KEY,
      CALLBACK_URL: agent.callbackUrl,
      CALLBACK_SECRET,
      ENCRYPTION_KEY: Buffer.alloc(32, 2).toString("base64"),
      DATABASE: database,
      COMPUTER_DOMAINS: "127.0.0.1",
    };
  }

  /** Nothing runs until `boot`. */
  static async create(database: string, agent: TestAgent): Promise<ServiceRun> {
    return new ServiceRun(database, agent, await freePort());
  }

  async boot(): Promise<void> {
    const service = NodeChildProcess.spawn(process.execPath, [BIN, "serve"], {
      env: this.#environment,
      stdio: ["ignore", "pipe", "inherit"],
    });
    this.#process = service;
    // Its only line says that it listens.
    await NodeEvents.EventEmitter.once(service.stdout, "data");
  }

  /** Ends it at once, as a crash does. */
  async crash(): Promise<void> {
    await this.#end("SIGKILL");
  }

  async call<Result>(userId: string, method: string, path: string, body?: object): Promise<Result> {
    const response = await this.#fetch(userId, method, path, body);
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text) as Result;
  }

  /** The status and code of a call that has to fail. */
  async refusal(
    userId: string,
    method: string,
    path: string,
    body?: object,
    key?: string,
  ): Promise<string> {
    const response = await this.#fetch(userId, method, path, body, key);
    const { error } = (await response.json()) as { error?: { code: string } };
    return `${response.status} ${error?.code}`;
  }

  /** Asks for a file that a task made. */
  file(userId: string, taskId: string, path: string, method = "GET"): Promise<Response> {
    return this.#fetch(userId, method, `/tasks/${taskId}/file?path=${encodeURIComponent(path)}`);
  }

  /** What a user types or opens on a computer to connect it to their account. */
  async connectCode(userId: string): Promise<string> {
    const { connectUrl } = await this.call<ConnectLink>(userId, "POST", "/connect-links", {
      accountName: `${userId}'s account`,
    });
    return connectUrl.slice(`${this.url}/link/`.length);
  }

  /** Adds a host for a user, who approves it. */
  async connect(host: T3Host, userId: string): Promise<ComputerView> {
    const computer = await this.call<ComputerView>(userId, "POST", "/computers", {
      url: host.mcpUrl,
      accountName: `${userId}'s account`,
    });
    await visit(computer.connectUrl ?? "", (page) => host.approveSignIn(page));
    return computer;
  }

  #fetch(userId: string, method: string, path: string, body?: object, key = API_KEY) {
    return fetch(`${this.url}/v1/users/${userId}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async #end(signal: NodeJS.Signals): Promise<void> {
    const service = this.#process;
    this.#process = undefined;
    if (service === undefined || service.exitCode !== null) return;
    service.kill(signal);
    await NodeEvents.EventEmitter.once(service, "exit");
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#end("SIGTERM");
  }
}

/**
 * The service and its agent, and a host that is not booted yet, with `agents` as `T3Host.create`
 * takes them. Cleans up through the context, because a test that times out never leaves its
 * `await using`.
 */
export async function startService(
  { onTestFinished }: TestContext,
  agents?: Readonly<Record<string, string>>,
) {
  const host = await T3Host.create(agents);
  onTestFinished(() => host[Symbol.asyncDispose]());
  const agent = await TestAgent.start();
  onTestFinished(() => agent[Symbol.asyncDispose]());
  const service = await ServiceRun.create(host.file("service.db"), agent);
  onTestFinished(() => service[Symbol.asyncDispose]());
  await service.boot();
  return { host, agent, service };
}

/** A task for the replay agent. `recording` names what it plays back. */
export const replayed = (id: string, recording: string) => ({
  id,
  message: `Please do ${id}.`,
  model: { instanceId: "replay", model: recording },
});

export const firstOptions = (waitingOn: WaitingOn) => {
  if (waitingOn.kind !== "answer") throw new Error("The agent asked for permission instead.");
  const answers = waitingOn.questions.map(({ id, options }) => [id, options[0]?.label]);
  return { key: waitingOn.key, answers: Object.fromEntries(answers) as Record<string, string> };
};

/**
 * Goes through a connect link as its user's browser does. `approve` acts on T3 Code's page and
 * returns where that sends them. Returns the title of the page they end on.
 */
export async function visit(
  connectUrl: string,
  approve: (page: URL) => Promise<string>,
): Promise<string> {
  let response = await fetch(connectUrl, { method: "POST", redirect: "manual" });
  const approval = response.headers.get("location");
  if (approval !== null) {
    const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    response = await fetch(await approve(new URL(approval)), { headers: { cookie } });
  }
  return /<h1>(.*)<\/h1>/.exec(await response.text())?.[1] ?? "";
}
