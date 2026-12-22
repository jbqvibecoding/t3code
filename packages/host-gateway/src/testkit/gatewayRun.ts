import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import type { FetchLike } from "@modelcontextprotocol/client";

import { HostConnection } from "../hostConnection.ts";
import { beginSignIn, completeSignIn } from "../hostOAuth.ts";
import type { FileStore } from "../taskStore.ts";
import { type HostContact, type TaskNotice, TaskTracker } from "../taskTracker.ts";
import type { T3Host } from "./t3Host.ts";

/** Signs the gateway in to a host, with the host's user approving. */
export async function signIn(host: T3Host, store: FileStore): Promise<void> {
  const page = await beginSignIn({
    host: host.mcpUrl,
    credentials: store,
    redirectUrl: "http://127.0.0.1/callback",
    clientName: "Host gateway test",
  });
  const callbackUrl = await host.approveSignIn(page);
  await completeSignIn({ host: host.mcpUrl, credentials: store, callbackUrl });
}

/** One life of a gateway process: its webhook receiver, its tracker and what it told the user. */
export class GatewayRun implements AsyncDisposable {
  readonly tracker: TaskTracker;
  readonly notices: Array<TaskNotice> = [];
  /** The webhooks the host sent, which a test can deliver again. */
  readonly webhooks: Array<Request> = [];
  readonly #changes = new NodeEvents.EventEmitter();
  readonly #receiver: NodeHttp.Server;
  readonly #connection: HostConnection;

  private constructor(
    host: T3Host,
    store: FileStore,
    receiver: NodeHttp.Server,
    fetch: FetchLike | undefined,
  ) {
    const { port } = receiver.address() as NodeNet.AddressInfo;
    this.#receiver = receiver;
    this.#connection = new HostConnection({
      host: host.mcpUrl,
      credentials: store,
      clientName: "Host gateway test",
      webhookUrl: `http://127.0.0.1:${port}/hosts/test`,
      ...(fetch === undefined ? {} : { fetch }),
    });
    receiver.on("request", (request, response) => void this.#receive(request, response));
    this.tracker = new TaskTracker({
      connection: this.#connection,
      tasks: store,
      notify: async (notice) => {
        this.notices.push(notice);
        this.#changes.emit("change");
      },
      onContact: () => this.#changes.emit("change"),
    });
  }

  static async open(
    host: T3Host,
    store: FileStore,
    options: { readonly fetch?: FetchLike } = {},
  ): Promise<GatewayRun> {
    const receiver = NodeHttp.createServer().listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(receiver, "listening");
    const run = new GatewayRun(host, store, receiver, options.fetch);
    await run.tracker.open();
    return run;
  }

  /** The nth notice of a kind, once the user has it. */
  async noticed<Kind extends TaskNotice["kind"]>(
    kind: Kind,
    nth = 1,
  ): Promise<Extract<TaskNotice, { kind: Kind }>> {
    for (;;) {
      const notice = this.notices.filter(
        (candidate): candidate is Extract<TaskNotice, { kind: Kind }> => candidate.kind === kind,
      )[nth - 1];
      if (notice !== undefined) return notice;
      await NodeEvents.EventEmitter.once(this.#changes, "change");
    }
  }

  async contact(contact: HostContact): Promise<void> {
    while (this.tracker.contact !== contact)
      await NodeEvents.EventEmitter.once(this.#changes, "change");
  }

  deliver(webhook: Request): Promise<Response> {
    return this.#connection.handleWebhook(webhook.clone());
  }

  /** How many threads the host has under a title. */
  async threadCount(title: string): Promise<number> {
    return (await this.#connection.findThreads(title)).length;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.tracker.close();
    this.#receiver.close();
    this.#receiver.closeAllConnections();
  }

  async #receive(incoming: NodeHttp.IncomingMessage, outgoing: NodeHttp.ServerResponse) {
    const webhook = new Request(`http://127.0.0.1${incoming.url}`, {
      method: "POST",
      headers: incoming.headers as Record<string, string>,
      body: await NodeStreamConsumers.text(incoming),
    });
    this.webhooks.push(webhook);
    const response = await this.deliver(webhook);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(await response.text());
  }
}
