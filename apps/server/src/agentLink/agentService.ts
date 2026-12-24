// oxlint-disable effecttsgo/node-builtin-import -- Node's own HTTP server reads these streams.
import type * as NodeStream from "node:stream";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { AgentLinkError, AgentLinkParties, TrimmedNonEmptyString } from "@t3tools/contracts";
import {
  AGENT_LINK_MAX_FRAME_BYTES,
  AGENT_LINK_PROTOCOL,
  AgentLinkStreams,
} from "@t3tools/host-gateway/agentLinkStreams";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const PATH = "/agent-link/v1";
const TIMEOUT = "15 seconds";

const unreachable = (cause: unknown) =>
  new AgentLinkError({ reason: "unreachable", message: "Your agent did not answer.", cause });

const ask = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* httpClient
    .execute(request)
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout(TIMEOUT),
      Effect.mapError(unreachable),
    );
  if (response.status === 404) {
    return yield* new AgentLinkError({
      reason: "code_unknown",
      message: "This code is mistyped, too old, or was used already.",
    });
  }
  if (response.status >= 300) return yield* unreachable(`HTTP ${response.status}`);
  return response;
});

const readJson = <Type>(schema: Schema.ConstraintDecoder<Type>) => {
  const read = HttpClientResponse.schemaBodyJson(schema);
  return (response: HttpClientResponse.HttpClientResponse) =>
    read(response).pipe(Effect.timeout(TIMEOUT), Effect.mapError(unreachable));
};

/** Whose agent a code belongs to. Does not use the code up. */
export const lookUp = Effect.fn("agentService.lookUp")(function* (
  serviceUrl: string,
  code: string,
) {
  const response = yield* ask(
    HttpClientRequest.post(`${serviceUrl}${PATH}/lookup`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ code }),
    ),
  );
  return yield* readJson(AgentLinkParties)(response);
});

const Joined = Schema.Struct({ computerId: TrimmedNonEmptyString });

/**
 * Uses a code up: from then on the service knows this computer by `secret`. It may be asked again
 * with the same one, since its answer can get lost. Returns what its pages call this computer.
 */
export const join = Effect.fn("agentService.join")(function* (
  serviceUrl: string,
  input: { readonly secret: string; readonly code: string; readonly name: string },
) {
  const { computerId } = yield* ask(
    HttpClientRequest.put(`${serviceUrl}${PATH}/computer`).pipe(
      HttpClientRequest.bearerToken(input.secret),
      HttpClientRequest.bodyJsonUnsafe({ code: input.code, name: input.name }),
    ),
  ).pipe(
    Effect.flatMap(readJson(Joined)),
    Effect.retry({
      times: 2,
      schedule: Schedule.exponential("1 second"),
      while: (error) => error.reason === "unreachable",
    }),
  );
  return computerId;
});

/** Makes the service forget this computer, and tell the agent so. */
export const leave = Effect.fn("agentService.leave")(function* (
  serviceUrl: string,
  secret: string,
) {
  yield* ask(
    HttpClientRequest.delete(`${serviceUrl}${PATH}/computer`).pipe(
      HttpClientRequest.bearerToken(secret),
    ),
  );
});

/** Why a socket ended, which decides when to open the next. */
export type SocketEnd = "lost" | "refused" | "update_required";

const socketRefusals: Readonly<Record<number, SocketEnd>> = {
  401: "refused",
  426: "update_required",
};

/** Holds one socket to the service, over which the service opens a stream for each request. */
export const holdSocket = (options: {
  readonly serviceUrl: string;
  readonly secret: string;
  readonly onOpen: () => void;
  readonly onStream: (stream: NodeStream.Duplex) => void;
}) =>
  Effect.callback<SocketEnd>((resume) => {
    const socket = new NodeWS.WebSocket(
      `${options.serviceUrl}${PATH}/socket`,
      AGENT_LINK_PROTOCOL,
      {
        headers: { authorization: `Bearer ${options.secret}` },
        handshakeTimeout: 20_000,
        maxPayload: AGENT_LINK_MAX_FRAME_BYTES,
        perMessageDeflate: false,
      },
    );
    socket.on("open", () => {
      // Within this event, or the service's first stream would come too early.
      new AgentLinkStreams(socket).accept(options.onStream);
      options.onOpen();
    });
    socket.on("unexpected-response", (request, { statusCode = 0 }) => {
      request.destroy();
      resume(Effect.succeed(socketRefusals[statusCode] ?? "lost"));
    });
    // `close` follows, but unheard this would end the process.
    socket.on("error", () => undefined);
    socket.on("close", () => resume(Effect.succeed("lost")));
    return Effect.sync(() => socket.terminate());
  });
