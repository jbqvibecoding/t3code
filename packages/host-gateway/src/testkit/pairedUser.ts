import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  CommandId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  type OrchestrationV2Command,
  RuntimeRequestId,
  ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import type { T3Host } from "./t3Host.ts";

type Reply = Pick<
  Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>,
  "decision" | "answers"
>;

/** The user in T3 Code itself: a paired client on the app's own WebSocket, not on MCP. */
export class PairedUser {
  readonly #origin: string;
  readonly #token: string;

  private constructor(origin: string, token: string) {
    this.#origin = origin;
    this.#token = token;
  }

  static async pair(host: T3Host): Promise<PairedUser> {
    return new PairedUser(host.origin, await host.userToken());
  }

  /** The threads under a title, which is what a task has in common with its thread. */
  async threads(title: string): Promise<ReadonlyArray<string>> {
    const { threads } = await this.#http<{
      threads: ReadonlyArray<{ id: string; title: string }>;
    }>("/api/orchestration/shell", "GET");
    return threads.filter((thread) => thread.title === title).map(({ id }) => id);
  }

  /** Settles what the thread waits on, as the card in the app does. */
  async respond(threadId: string, reply: Reply): Promise<void> {
    const command: OrchestrationV2Command = {
      type: "runtime-request.respond",
      commandId: CommandId.make(crypto.randomUUID()),
      threadId: ThreadId.make(threadId),
      requestId: RuntimeRequestId.make(await this.#pendingRequest(threadId)),
      ...reply,
    };
    const { ticket } = await this.#http<{ ticket: string }>("/api/auth/websocket-ticket", "POST");
    const url = new URL("/ws", this.#origin.replace(/^http/, "ws"));
    url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
    url.searchParams.set("wsTicket", ticket);
    const protocol = RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Socket.layerWebSocket(url.href)),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    );
    await RpcClient.make(WsRpcGroup).pipe(
      Effect.flatMap((client) => client["orchestration.dispatchCommand"](command)),
      Effect.provide(protocol),
      Effect.scoped,
      Effect.runPromise,
    );
  }

  async #pendingRequest(threadId: string): Promise<string> {
    const { projection } = await this.#http<{
      projection: { runtimeRequests: ReadonlyArray<{ id: string; status: string }> };
    }>(`/api/orchestration/threads/${encodeURIComponent(threadId)}`, "GET");
    const pending = projection.runtimeRequests.find((request) => request.status === "pending");
    if (pending === undefined) throw new Error("The thread waits on nothing.");
    return pending.id;
  }

  async #http<Body>(path: string, method: string): Promise<Body> {
    const response = await fetch(`${this.#origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#token}`,
        [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
      },
    });
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as Body;
  }
}
