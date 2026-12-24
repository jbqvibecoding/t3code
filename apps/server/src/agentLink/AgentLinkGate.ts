import {
  type AuthSessionId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpProviderCapability,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListItem,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadWaitInput,
  ProviderInstanceId,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { FILE_PATHS } from "@t3tools/host-gateway/fileApi";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as Sse from "effect/encoding/Sse";
import {
  HttpClient,
  HttpClientRequest,
  HttpIncomingMessage,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import { listTaskFiles, sendTaskFile } from "./taskFiles.ts";

/** The agent that a request over the link comes from. */
export class LinkedAgent extends Context.Service<
  LinkedAgent,
  {
    /** Every thread it starts here carries this. */
    readonly sessionId: AuthSessionId;
    /** Its sign-in to this server's `/mcp`, which the agent's service never gets to see. */
    readonly token: string;
  }
>()("t3/agentLink/AgentLinkGate/LinkedAgent") {}

const MAX_BODY = ByteSize.mebibytes(2);
const MAX_JSON = ByteSize.kibibytes(256);

const Meta = Schema.optionalKey(Schema.Record(Schema.String, Schema.Json));
const envelope = {
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Union([Schema.String, Schema.Int]),
};
const toolCall = <const Name extends string, Arguments extends Schema.Top>(
  name: Name,
  parameters: Arguments,
) =>
  Schema.Struct({
    ...envelope,
    method: Schema.Literal("tools/call"),
    params: Schema.Struct({ name: Schema.Literal(name), arguments: parameters, _meta: Meta }),
  });

/** `Schema.Struct({})` takes anything, however strict its reader. */
const NoArguments = Schema.Record(Schema.String, Schema.Never);

/**
 * All that the agent's service may ask of T3 Code's own tools. Anything else is refused, down to
 * single arguments, so that new ones do not open by themselves.
 */
const AgentRequest = Schema.Union([
  Schema.Struct({
    ...envelope,
    method: Schema.Literals(["server/discover", "events/list"]),
    params: Schema.Struct({ _meta: Meta }),
  }),
  Schema.Struct({
    ...envelope,
    method: Schema.Literal("events/stream"),
    params: Schema.Struct({
      name: Schema.Literals(["thread.run_settled", "thread.needs_input", "thread.input_resolved"]),
      cursor: Schema.NullOr(Schema.String),
      _meta: Meta,
    }),
  }),
  toolCall("t3_environment_read", NoArguments),
  toolCall("orchestrator_capabilities", NoArguments),
  toolCall(
    "t3_thread_launch",
    Schema.Struct({
      title: TrimmedNonEmptyString,
      message: Schema.String,
      outputSchema: OrchestratorMcpThreadSendInput.fields.outputSchema,
      clientRequestId: OrchestratorMcpClientRequestId,
      // Always in a new folder of its own, and never without asking the user first.
      scratch: Schema.Literal(true),
      runtimeMode: Schema.Literal("approval-required"),
      modelSelection: Schema.optional(
        Schema.Struct({ instanceId: ProviderInstanceId, model: TrimmedNonEmptyString }),
      ),
    }),
  ),
  toolCall(
    "t3_thread_send",
    Schema.Struct(
      Struct.pick(OrchestratorMcpThreadSendInput.fields, [
        "threadId",
        "message",
        "outputSchema",
        "clientRequestId",
      ]),
    ),
  ),
  toolCall(
    "t3_thread_interrupt",
    Schema.Struct(Struct.pick(OrchestratorMcpThreadInterruptInput.fields, ["threadId", "stop"])),
  ),
  toolCall(
    "t3_thread_list",
    Schema.Struct(
      Struct.pick(OrchestratorMcpThreadListInput.fields, ["allProjects", "titleContains", "limit"]),
    ),
  ),
  toolCall(
    "t3_thread_read",
    Schema.Struct(
      Struct.pick(OrchestratorMcpThreadReadInput.fields, [
        "threadId",
        "itemId",
        "textOffset",
        "view",
        "afterPosition",
        "beforePosition",
        "limit",
        "runLimit",
        "maxCharsPerItem",
      ]),
    ),
  ),
  toolCall(
    "t3_thread_wait",
    Schema.Struct(
      Struct.pick(OrchestratorMcpThreadWaitInput.fields, [
        "threadId",
        "runId",
        "untilDelegatedWorkSettled",
        "timeoutMs",
      ]),
    ),
  ),
  toolCall(
    "t3_pending_request",
    Schema.Struct({
      action: Schema.Literals(["list", "read", "respond"]),
      threadId: ThreadId,
      requestId: Schema.optional(RuntimeRequestId),
      answers: Schema.optional(ProviderUserInputAnswers),
    }),
  ),
]);
type AgentRequest = typeof AgentRequest.Type;

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(AgentRequest), {
  onExcessProperty: "error",
});

// Of the answers that are not only about its own work, the agent gets no more than these parts.
const decodeEnvironment = Schema.decodeUnknownEffect(Schema.Struct({ label: Schema.String }));
const decodeCapabilities = Schema.decodeUnknownEffect(
  Schema.Struct({
    providers: Schema.Array(
      Schema.Struct({
        ...Struct.pick(OrchestratorMcpProviderCapability.fields, [
          "providerInstanceId",
          "driverKind",
          "displayName",
          "constraints",
        ]),
        models: Schema.Array(Schema.Struct({ id: Schema.String })),
      }),
    ),
  }),
);
const decodeThreadList = Schema.decodeUnknownEffect(
  Schema.Struct({
    threads: Schema.Array(
      Schema.Struct(
        Struct.pick(OrchestratorMcpThreadListItem.fields, ["threadId", "title", "link"]),
      ),
    ),
  }),
);

const decodeToolAnswer = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...envelope,
    result: Schema.Struct({
      _meta: Meta,
      resultType: Schema.optionalKey(Schema.String),
      isError: Schema.optionalKey(Schema.Boolean),
      content: Schema.Json,
      structuredContent: Schema.optionalKey(Schema.Json),
    }),
  }),
);

const decodeEventMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optionalKey(
        Schema.Literals([
          "notifications/events/active",
          "notifications/events/heartbeat",
          "notifications/events/event",
          "notifications/events/error",
          "notifications/events/terminated",
        ]),
      ),
      params: Schema.optionalKey(
        Schema.Struct({ data: Schema.optionalKey(Schema.Struct({ threadId: ThreadId })) }),
      ),
    }),
  ),
);

const encodeText = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const refusal = (status: number, code: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code } }, { status });

const toolAnswer = (id: AgentRequest["id"], result: { readonly [key: string]: unknown }) =>
  HttpServerResponse.jsonUnsafe({
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", ...result },
  });

/** As T3 Code answers for a thread that does not exist, so that its own threads stay unknown. */
const threadNotFound = (id: AgentRequest["id"]) =>
  toolAnswer(id, {
    isError: true,
    content: [
      {
        type: "text",
        text: '{"_tag":"OrchestratorMcpFailure","code":"thread_not_found","message":"The thread was not found."}',
      },
    ],
  });

/** Tells a thread that the linked agent started, or that came out of such a one, from the rest. */
const ownThreads = Effect.gen(function* () {
  const { sessionId } = yield* LinkedAgent;
  const threads = yield* ThreadManagement.ThreadManagementService;
  return (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.map((thread) => thread?.linkOrigin?.sessionId === sessionId));
});

/** Takes only JSON of this shape, and of what goes wrong inside it tells no more than that. */
export const route = <Body, E, R>(
  path: `/${string}`,
  schema: Schema.ConstraintDecoder<Body>,
  answer: (body: Body) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) => {
  // An option, because the error would quote what it could not read, such as a secret.
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  });
  return HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const text = yield* request.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_JSON),
      );
      const body = decode(text);
      return Option.isNone(body) ? refusal(400, "invalid_request") : yield* answer(body.value);
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not answer over the agent link.", { path, cause }).pipe(
          Effect.as(refusal(503, "unavailable")),
        ),
      ),
    ),
  );
};

/** Keeps an answer to the agent's own tasks. Of any other thread it says that there is none. */
export const aboutOwnTask = <Body extends { readonly threadId: ThreadId }, E, R>(
  answer: (body: Body) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.fnUntraced(function* (body: Body) {
    const isOwn = yield* ownThreads;
    return (yield* isOwn(body.threadId)) ? yield* answer(body) : refusal(404, "thread_not_found");
  });

export const TaskFileRequest = Schema.Struct({ threadId: ThreadId, path: Schema.String });

export const answerWithFile = ({ threadId, path }: typeof TaskFileRequest.Type) =>
  Effect.map(sendTaskFile(threadId, path), (file) => file ?? refusal(404, "file_not_found"));

/** T3 Code's events leave out that an agent asks for a secret, and it only waits some minutes. */
const secretRequestEvents = Effect.fnUntraced(function* (
  subscriptionId: AgentRequest["id"],
  name: "thread.needs_input" | "thread.input_resolved",
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const isOwn = yield* ownThreads;
  return threads.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "secret_request" &&
        (event.payload.secretStatus === "pending") === (name === "thread.needs_input"),
    ),
    Stream.filterEffect(({ threadId }) => isOwn(threadId)),
    Stream.mapEffect(({ id, threadId, occurredAt }) =>
      encodeText({
        jsonrpc: "2.0",
        method: "notifications/events/event",
        params: {
          eventId: `secret-request:${id}`,
          name,
          timestamp: DateTime.formatIso(occurredAt),
          data: { threadId },
          _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
        },
      }),
    ),
  );
});

/** Asks this server's own `/mcp`, which checks the agent's sign-in and access once more. */
const askThisServer = Effect.fnUntraced(function* (
  { method, params, ...call }: AgentRequest,
  protocolVersion: string | undefined,
) {
  const agent = yield* LinkedAgent;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const { address } = yield* HttpServer.HttpServer;
  if (!NetAddress.isInetAddress(address)) return yield* Effect.die("The server has no port.");
  return yield* httpClient.execute(
    HttpClientRequest.post(`http://${loopbackUrlHostForAddress(address)}:${address.port}/mcp`).pipe(
      HttpClientRequest.setHeaders({
        accept: "application/json, text/event-stream",
        "accept-encoding": "identity",
        "mcp-method": method,
        ...("name" in params ? { "mcp-name": params.name } : {}),
        ...(protocolVersion === undefined ? {} : { "mcp-protocol-version": protocolVersion }),
      }),
      HttpClientRequest.bearerToken(agent.token),
      HttpClientRequest.bodyJsonUnsafe({ ...call, method, params }),
    ),
  );
});

/**
 * T3 Code keeps a linked environment from changing threads that it did not start, but lets it read
 * all of them. An agent over the link gets to see only its own.
 */
const answerAgent = Effect.fn("AgentLinkGate.answer")(function* () {
  const isOwn = yield* ownThreads;

  const ownPart = (tool: string, content: unknown) => {
    switch (tool) {
      case "t3_environment_read":
        return decodeEnvironment(content);
      case "orchestrator_capabilities":
        return decodeCapabilities(content);
      case "t3_thread_list":
        return decodeThreadList(content).pipe(
          Effect.flatMap((list) => Effect.filter(list.threads, ({ threadId }) => isOwn(threadId))),
          Effect.map((own) => ({ threads: own })),
        );
      default:
        return undefined;
    }
  };

  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY),
  );
  const call = Option.getOrUndefined(decodeRequest(body));
  if (call === undefined) return refusal(403, "not_allowed");
  const { method, params } = call;
  if ("arguments" in params && "threadId" in params.arguments) {
    if (!(yield* isOwn(params.arguments.threadId))) return threadNotFound(call.id);
  }

  const response = yield* askThisServer(call, request.headers["mcp-protocol-version"]);
  // To the service these would mean that the user has to connect this computer again.
  if (response.status === 401 || response.status === 403) return refusal(503, "unavailable");
  if (response.status !== 200) {
    return HttpServerResponse.jsonUnsafe(yield* response.json, { status: response.status });
  }

  if (method === "events/stream") {
    const ownEvents = response.stream.pipe(
      Stream.decodeText,
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.filterEffect(({ data }) => {
        const message = Option.getOrUndefined(decodeEventMessage(data));
        if (message?.method !== "notifications/events/event") {
          return Effect.succeed(message !== undefined);
        }
        const threadId = message.params?.data?.threadId;
        return threadId === undefined ? Effect.succeed(false) : isOwn(threadId);
      }),
      Stream.map(({ data }) => data),
    );
    const events =
      params.name === "thread.run_settled"
        ? ownEvents
        : Stream.merge(ownEvents, yield* secretRequestEvents(call.id, params.name), {
            haltStrategy: "left",
          });
    return HttpServerResponse.stream(
      events.pipe(
        Stream.map((data) => `data: ${data}\n\n`),
        Stream.encodeText,
      ),
      { contentType: "text/event-stream" },
    );
  }

  const answer = yield* response.json;
  if (method !== "tools/call") return HttpServerResponse.jsonUnsafe(answer);
  const { result } = yield* decodeToolAnswer(answer);
  const own = result.isError === true ? undefined : ownPart(params.name, result.structuredContent);
  if (own === undefined) return HttpServerResponse.jsonUnsafe(answer);
  const structuredContent = yield* own;
  return toolAnswer(call.id, {
    _meta: result._meta,
    structuredContent,
    content: [{ type: "text", text: yield* encodeText(structuredContent) }],
  });
});

const mcp = HttpRouter.add(
  "POST",
  "/mcp",
  answerAgent().pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not answer the linked agent.", { cause }).pipe(
        Effect.as(refusal(503, "unavailable")),
      ),
    ),
  ),
);

const files = route(
  FILE_PATHS.list,
  Schema.Struct({ threadId: ThreadId }),
  aboutOwnTask(({ threadId }) =>
    Effect.map(listTaskFiles(threadId), (list) => HttpServerResponse.jsonUnsafe(list)),
  ),
);

const file = route(FILE_PATHS.read, TaskFileRequest, aboutOwnTask(answerWithFile));

export const layer = Layer.mergeAll(mcp, files, file);
