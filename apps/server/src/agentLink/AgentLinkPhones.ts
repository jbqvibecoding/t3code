import {
  type AuthSessionId,
  CommandId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts";
import { PHONE_DECISIONS, PHONE_PATHS } from "@t3tools/host-gateway/phoneApi";
import * as ByteSize from "effect/ByteSize";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { deriveAuthClientMetadata } from "../auth/utils.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as AgentLinkGate from "./AgentLinkGate.ts";
import { readWaitingRequests } from "./waitingRequests.ts";

/**
 * Lets phones that the user paired at this computer answer what the linked agent's tasks ask for.
 * Their pages come from the agent's service, which is why the service cannot be the one to decide:
 * without a sign-in from here it gets nothing, and this computer checks every answer itself.
 */

const CODE_TTL = Duration.minutes(10);
const PHONE_TTL = Duration.days(180);
const MAX_BODY = ByteSize.kibibytes(256);

/** Ties a phone to one link. It carries no scope, so it opens nothing else in T3 Code. */
const phoneSubject = (sessionId: AuthSessionId) => `agent-link-phone:${sessionId}`;

/** What pairs one phone, once. */
export const newCode = Effect.fn("AgentLinkPhones.newCode")(function* (link: {
  readonly sessionId: AuthSessionId;
  readonly agentName: string;
}) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  return yield* auth.createPairingLink({
    subject: phoneSubject(link.sessionId),
    label: `Phone for ${link.agentName}`,
    ttl: CODE_TTL,
    scopes: [],
  });
});

/** Ends all phones and codes of a link. */
export const end = Effect.fn("AgentLinkPhones.end")(function* (sessionId: AuthSessionId) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const subject = phoneSubject(sessionId);
  // Codes first, or one could still turn into a phone.
  for (const code of yield* auth.listPairingLinks()) {
    if (code.subject === subject) yield* auth.revokePairingLink(code.id);
  }
  for (const phone of yield* auth.listSessions()) {
    if (phone.subject === subject) yield* auth.revokeSession(phone.sessionId);
  }
});

const { refusal } = AgentLinkGate;
const done = HttpServerResponse.empty({ status: 204 });

const route = <Body, E, R>(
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
        Effect.provideService(HttpIncomingMessage.MaxBodySize, MAX_BODY),
      );
      const body = decode(text);
      return Option.isNone(body) ? refusal(400, "invalid_request") : yield* answer(body.value);
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not answer a phone.", { cause }).pipe(
          Effect.as(refusal(503, "unavailable")),
        ),
      ),
    ),
  );
};

/**
 * The sign-in of the phone that asks, if this computer gave it one. Read again for each request,
 * so a phone that the user removed is out at once.
 */
const pairedPhone = Effect.gen(function* () {
  const { sessionId } = yield* AgentLinkGate.LinkedAgent;
  const sessions = yield* SessionStore.SessionStore;
  const token = EnvironmentAuth.parseBearerToken(yield* HttpServerRequest.HttpServerRequest);
  if (token === null) return undefined;
  const session = yield* sessions
    .verify(token)
    .pipe(Effect.catchIf(SessionStore.isSessionCredentialInvalidError, () => Effect.undefined));
  return session?.subject === phoneSubject(sessionId) ? session.sessionId : undefined;
});

/** For a paired phone only, and only about the agent's own tasks. */
const taskRoute = <Body extends { readonly threadId: ThreadId }, E, R>(
  path: `/${string}`,
  schema: Schema.ConstraintDecoder<Body>,
  answer: (body: Body) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  route(
    path,
    schema,
    Effect.fnUntraced(function* (body) {
      if ((yield* pairedPhone) === undefined) return refusal(401, "not_paired");
      const isOwn = yield* AgentLinkGate.ownThreads;
      return (yield* isOwn(body.threadId)) ? yield* answer(body) : refusal(404, "thread_not_found");
    }),
  );

const pair = route(
  PHONE_PATHS.pair,
  Schema.Struct({ code: TrimmedNonEmptyString }),
  Effect.fn("AgentLinkPhones.pair")(function* ({ code }) {
    const subject = phoneSubject((yield* AgentLinkGate.LinkedAgent).sessionId);
    const grants = yield* PairingGrantStore.PairingGrantStore;
    const grant = yield* grants
      .consume(code, { allowedSubject: subject })
      .pipe(
        Effect.catchIf(
          Schema.is(PairingGrantStore.BootstrapCredentialInvalidError),
          () => Effect.undefined,
        ),
      );
    if (grant?.subject !== subject) return refusal(404, "code_unknown");
    const sessions = yield* SessionStore.SessionStore;
    // Listed twice, a lost phone would look removed after only one of them is.
    const former = yield* pairedPhone;
    if (former !== undefined) yield* sessions.revoke(former);
    const { token } = yield* sessions.issue({
      subject,
      scopes: [],
      method: "bearer-access-token",
      ttl: PHONE_TTL,
      client: deriveAuthClientMetadata({
        request: yield* HttpServerRequest.HttpServerRequest,
        presented: grant.label === undefined ? {} : { label: grant.label },
      }),
    });
    return HttpServerResponse.jsonUnsafe({ token });
  }),
);

const task = taskRoute(PHONE_PATHS.task, Schema.Struct({ threadId: ThreadId }), ({ threadId }) =>
  readWaitingRequests(threadId).pipe(
    Effect.map((waiting) => HttpServerResponse.jsonUnsafe(waiting)),
  ),
);

const approval = taskRoute(
  PHONE_PATHS.approval,
  Schema.Struct({
    threadId: ThreadId,
    requestId: RuntimeRequestId,
    decision: Schema.Literals(PHONE_DECISIONS),
  }),
  Effect.fn("AgentLinkPhones.decide")(function* ({ threadId, requestId, decision }) {
    const { approvals } = yield* readWaitingRequests(threadId);
    const asked = approvals.find(({ id }) => id === requestId);
    if (asked === undefined) return refusal(409, "not_waiting");
    if (!asked.decisions.includes(decision)) return refusal(409, "not_offered");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const random = yield* SecureRandom.SecureRandom;
    yield* threads.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`agent-link-phone:${yield* random.uuidV4()}`),
      threadId,
      requestId,
      decision,
      createdBy: "user",
      creationSource: "mobile",
    });
    return done;
  }),
);

const secret = taskRoute(
  PHONE_PATHS.secret,
  Schema.Struct({
    threadId: ThreadId,
    itemId: TurnItemId,
    /** By field name. Null when the user gives none. */
    values: Schema.NullOr(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  }),
  Effect.fn("AgentLinkPhones.answerSecret")(function* ({ threadId, itemId, values }) {
    const requests = yield* SecretRequests.SecretRequests;
    const single = values?.[""];
    return yield* requests
      .answer({
        threadId,
        turnItemId: itemId,
        answer:
          values === null
            ? { type: "decline" }
            : single === undefined
              ? { type: "save", values }
              : { type: "save", secret: single },
      })
      .pipe(
        Effect.as(done),
        Effect.catch((error) => {
          switch (error.reason) {
            case "already_answered":
            case "agent_stopped":
            case "not_found":
              return Effect.succeed(refusal(409, "not_waiting"));
            case "fields_mismatch":
              return Effect.succeed(refusal(400, "invalid_request"));
            default:
              return Effect.fail(error);
          }
        }),
      );
  }),
);

export const layer = Layer.mergeAll(pair, task, approval, secret);
