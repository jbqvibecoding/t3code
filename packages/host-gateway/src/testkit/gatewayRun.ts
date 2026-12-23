import * as NodeEvents from "node:events";

import type { FetchLike } from "@modelcontextprotocol/client";

import { HostConnection } from "../hostConnection.ts";
import { beginSignIn, completeSignIn, type CredentialStore } from "../hostOAuth.ts";
import { ServiceDatabase } from "../service/serviceDatabase.ts";
import type { TaskStore } from "../taskStore.ts";
import { type TaskNotice, TaskTracker } from "../taskTracker.ts";
import type { T3Host } from "./t3Host.ts";

type HostStore = CredentialStore & TaskStore;

/** What a gateway keeps about one host, across its runs. */
export function hostStore({ mcpUrl }: T3Host): HostStore {
  const database = new ServiceDatabase(":memory:", new Uint8Array(32));
  const computer = { userId: "me", host: mcpUrl, accountName: "Me", name: "Test host" };
  return database.storeOf(database.addComputer(computer));
}

/** Signs the gateway in to a host, with the host's user approving. */
export async function signIn(host: T3Host, store: HostStore): Promise<void> {
  const page = await beginSignIn({
    host: host.mcpUrl,
    credentials: store,
    redirectUrl: "http://127.0.0.1/callback",
    clientName: "Host gateway test",
  });
  const callbackUrl = await host.approveSignIn(page);
  await completeSignIn({ host: host.mcpUrl, credentials: store, callbackUrl });
}

/** One life of a gateway process: its tracker and what it told the user. */
export class GatewayRun implements AsyncDisposable {
  readonly tracker: TaskTracker;
  readonly notices: Array<TaskNotice> = [];
  readonly #changes = new NodeEvents.EventEmitter();
  readonly #connection: HostConnection;

  private constructor(host: T3Host, store: HostStore, fetch: FetchLike | undefined) {
    this.#connection = new HostConnection({
      host: host.mcpUrl,
      credentials: store,
      clientName: "Host gateway test",
      ...(fetch === undefined ? {} : { fetch }),
    });
    this.tracker = new TaskTracker({
      connection: this.#connection,
      tasks: store,
      notify: async (notice) => {
        this.notices.push(notice);
        this.#changes.emit("change");
      },
    });
  }

  static async open(
    host: T3Host,
    store: HostStore,
    options: { readonly fetch?: FetchLike } = {},
  ): Promise<GatewayRun> {
    const run = new GatewayRun(host, store, options.fetch);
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

  /** How many threads the host has under a title. */
  async threadCount(title: string): Promise<number> {
    return (await this.#connection.findThreads(title)).length;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.tracker.close();
  }
}
