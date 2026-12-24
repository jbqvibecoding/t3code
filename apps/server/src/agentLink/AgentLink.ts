// oxlint-disable effecttsgo/node-builtin-import -- An HTTP server that never listens reads what comes over the link.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  type AgentLinkConnection,
  AgentLinkError,
  AgentLinkParties,
  type AgentLinkPhoneCode,
  type AgentLinkState,
  AuthSessionId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { type HttpClient, HttpRouter, type HttpServer, HttpServerRequest } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { agentLinkUrlConfig } from "../cloud/publicConfig.ts";
import type * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as AgentLinkGate from "./AgentLinkGate.ts";
import * as AgentLinkPhones from "./AgentLinkPhones.ts";
import * as agentService from "./agentService.ts";

/**
 * Lets the agent that this build belongs to hand work to this computer. The computer calls the
 * agent's service and keeps that connection open, so its user has no address to give and no port
 * to open. The agent is a linked environment to T3 Code: its user sees and revokes it in Sharing &
 * access, it asks before it does anything, and it can change only what it started.
 */
export class AgentLink extends Context.Service<
  AgentLink,
  {
    readonly state: Effect.Effect<AgentLinkState, AgentLinkError>;
    /** Whose agent a code is from, to ask the user before connecting. */
    readonly lookUp: (code: string) => Effect.Effect<AgentLinkParties, AgentLinkError>;
    /** Connects this computer instead of whatever it was connected to. */
    readonly connect: (code: string) => Effect.Effect<AgentLinkState, AgentLinkError>;
    readonly disconnect: Effect.Effect<AgentLinkState, AgentLinkError>;
    /** Pairs one phone with this computer, to approve there what the agent's tasks ask for. */
    readonly newPhoneCode: Effect.Effect<AgentLinkPhoneCode, AgentLinkError>;
  }
>()("t3/agentLink/AgentLink") {}

const SECRET_NAME = "agent-link";
const FIRST_RETRY = Duration.seconds(1);
const LAST_RETRY = Duration.minutes(1);
/** Nothing changes by itself after a refusal, but its cause can go away on the service. */
const REFUSED_RETRY = Duration.hours(1);
/** A connection that ends sooner counts as another failed attempt. */
const STABLE = Duration.minutes(1);

const SavedLink = Schema.Struct({
  serviceUrl: Schema.String,
  ...AgentLinkParties.fields,
  /** What the service's pages call this computer. */
  computerId: Schema.String,
  /** What the service knows this computer by. */
  secret: Schema.String,
  /** The agent's session here. */
  sessionId: AuthSessionId,
  token: Schema.String,
});
type SavedLink = typeof SavedLink.Type;

const encodeSaved = Schema.encodeEffect(Schema.fromJsonString(SavedLink));
const decodeSaved = Schema.decodeUnknownEffect(Schema.fromJsonString(SavedLink));

const storageError = (cause: unknown) =>
  new AgentLinkError({
    reason: "storage",
    message: "This computer could not save or read its connection.",
    cause,
  });

/** What the calls in both directions need. */
type Outside =
  | EnvironmentAuth.EnvironmentAuth
  | HttpClient.HttpClient
  | HttpServer.HttpServer
  | PairingGrantStore.PairingGrantStore
  | Path.Path
  | SecretRequests.SecretRequests
  | SecureRandom.SecureRandom
  | ServerConfig.ServerConfig
  | SessionStore.SessionStore
  | ThreadManagement.ThreadManagementService;

const make = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<Outside>();
  const configuredUrl = yield* agentLinkUrlConfig;
  const scope = yield* Effect.scope;
  const changes = yield* Semaphore.make(1);
  const current = yield* Ref.make<
    { readonly link: SavedLink; readonly connection: AgentLinkConnection } | undefined
  >(undefined);
  const follower = yield* FiberHandle.make();

  const serviceUrl = Effect.fromOption(
    configuredUrl,
    () =>
      new AgentLinkError({ reason: "unavailable", message: "This program belongs to no agent." }),
  );
  const show = (link: SavedLink, connection: AgentLinkConnection) =>
    Ref.set(current, { link, connection });
  const state = Effect.gen(function* () {
    const now = yield* Ref.get(current);
    if (now === undefined) return { link: null };
    const { sessionId, agentName, accountName } = now.link;
    const phones = yield* AgentLinkPhones.list(sessionId).pipe(Effect.mapError(storageError));
    return {
      link: { agentName, accountName, connection: now.connection, phones: phones.length },
    };
  }).pipe(Effect.provideContext(context), Effect.withSpan("AgentLink.state"));

  /** Takes away what the agent had here, and tells its service, which may be out of reach. */
  const end = Effect.fn("AgentLink.end")(function* (
    link: Pick<SavedLink, "serviceUrl" | "secret" | "sessionId">,
  ) {
    yield* auth.revokeSession(link.sessionId).pipe(Effect.ignore({ log: true }));
    yield* AgentLinkPhones.end(link.sessionId).pipe(Effect.ignore({ log: true }));
    yield* agentService.leave(link.serviceUrl, link.secret).pipe(Effect.ignore({ log: true }));
  });

  /** T3 Code ends the session of a linked environment that nobody used for a month. */
  const renewSession = (link: SavedLink) =>
    auth
      .authenticateMcpClient(
        HttpServerRequest.fromWeb(
          new Request("http://localhost/mcp", {
            headers: { authorization: `Bearer ${link.token}` },
          }),
        ),
      )
      .pipe(Effect.ignore({ log: true }));

  /** Returns when the user, or a month without any use, ended the agent's session here. */
  const stayConnected = Effect.fn("AgentLink.stayConnected")(function* (link: SavedLink) {
    const answer = yield* HttpRouter.toHttpEffect(
      Layer.merge(AgentLinkGate.layer, AgentLinkPhones.layer),
    );
    const handler = yield* NodeHttpServer.makeHandler(answer, { scope: yield* Effect.scope }).pipe(
      Effect.provideService(AgentLinkGate.LinkedAgent, link),
    );
    const server = NodeHttp.createServer(handler);
    yield* renewSession(link).pipe(Effect.repeat(Schedule.spaced("1 day")), Effect.forkScoped);
    const runFork = Effect.runForkWith(yield* Effect.context<never>());

    let delay = FIRST_RETRY;
    while (true) {
      const startedAt = yield* Clock.monotonicTimeNanos;
      const ending = yield* agentService
        .holdSocket({
          serviceUrl: link.serviceUrl,
          secret: link.secret,
          onOpen: () => void runFork(Effect.andThen(show(link, "connected"), renewSession(link))),
          onStream: (stream) => void server.emit("connection", stream),
        })
        .pipe(
          Effect.raceFirst(
            sessions.awaitInvalidation(link.sessionId).pipe(
              Effect.as("session_ended" as const),
              Effect.catch((cause) =>
                Effect.logWarning("Could not follow the linked agent's session.", { cause }).pipe(
                  Effect.as("lost" as const),
                ),
              ),
            ),
          ),
        );
      if (ending === "session_ended") return;
      yield* show(link, ending === "lost" ? "connecting" : ending);
      const lasted = Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt);
      delay = Duration.isGreaterThan(lasted, STABLE)
        ? FIRST_RETRY
        : Duration.min(Duration.times(delay, 2), LAST_RETRY);
      // At different moments, or all computers would come back to a restarted service at once.
      const spread = yield* Random.nextBetween(0.5, 1);
      yield* Effect.sleep(ending === "lost" ? Duration.times(delay, spread) : REFUSED_RETRY);
    }
  }, Effect.scoped);

  const forget = Effect.fnUntraced(function* (link: SavedLink) {
    yield* secrets.remove(SECRET_NAME).pipe(Effect.mapError(storageError));
    yield* Ref.set(current, undefined);
    yield* end(link);
  });

  const follow = Effect.fnUntraced(function* (link: SavedLink) {
    yield* show(link, "connecting");
    yield* FiberHandle.run(
      follower,
      stayConnected(link).pipe(
        Effect.andThen(changes.withPermit(forget(link))),
        Effect.catch((cause) =>
          Effect.logError("Could not remove an ended link to the agent.", { cause }),
        ),
        Effect.provideContext(context),
      ),
    );
  });

  /** Goes on when whoever asked stops listening: half of it would leave a link that nobody sees. */
  const change = <A, E>(effect: Effect.Effect<A, E, Outside>): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideContext(context),
      changes.withPermit,
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    );

  const connect = Effect.fn("AgentLink.connect")(function* (code: string) {
    const url = yield* serviceUrl;
    const parties = yield* agentService.lookUp(url, code);
    const { label } = yield* environment.getDescriptor;
    const secret = Base64Url.encode(yield* random.randomBytes(32).pipe(Effect.orDie));
    const session = yield* auth
      .issueMcpClientSession({
        label: parties.agentName,
        access: "approval-required",
        peerLink: true,
        client: { deviceType: "bot" },
      })
      .pipe(Effect.mapError(storageError));
    const { sessionId, token } = session;
    const link = yield* Effect.gen(function* () {
      const name = label.slice(0, 200);
      const computerId = yield* agentService.join(url, { secret, code, name });
      const joined: SavedLink = {
        serviceUrl: url,
        ...parties,
        computerId,
        secret,
        sessionId,
        token,
      };
      const saved = yield* encodeSaved(joined).pipe(Effect.orDie);
      yield* secrets
        .set(SECRET_NAME, new TextEncoder().encode(saved))
        .pipe(Effect.mapError(storageError));
      return joined;
    }).pipe(Effect.tapError(() => end({ serviceUrl: url, secret, sessionId })));
    const previous = yield* Ref.get(current);
    yield* follow(link);
    if (previous !== undefined) yield* end(previous.link);
    return yield* state;
  }, change);

  const disconnect = Effect.gen(function* () {
    const now = yield* Ref.get(current);
    if (now !== undefined) {
      yield* FiberHandle.clear(follower);
      yield* forget(now.link);
    }
    return yield* state;
  }).pipe(change, Effect.withSpan("AgentLink.disconnect"));

  const newPhoneCode = Effect.gen(function* () {
    const now = yield* Ref.get(current);
    if (now === undefined) {
      return yield* new AgentLinkError({
        reason: "not_connected",
        message: "This computer is not connected to your agent.",
      });
    }
    const { serviceUrl: url, computerId } = now.link;
    const { credential: code, expiresAt } = yield* AgentLinkPhones.newCode(now.link).pipe(
      Effect.mapError(storageError),
    );
    return { url: `${url}/computers/${computerId}/phones?code=${code}`, code, expiresAt };
  }).pipe(change, Effect.withSpan("AgentLink.newPhoneCode"));

  const restore = Effect.gen(function* () {
    const saved = yield* secrets.get(SECRET_NAME);
    if (Option.isNone(saved)) return;
    const link = yield* decodeSaved(new TextDecoder().decode(saved.value));
    // A build for another agent, or for none.
    if (link.serviceUrl === Option.getOrUndefined(configuredUrl)) yield* follow(link);
  }).pipe(
    changes.withPermit,
    Effect.catch((cause) => Effect.logError("Could not read the link to the agent.", { cause })),
  );
  yield* ServerActivation.forkParked(restore);

  return AgentLink.of({
    state,
    lookUp: Effect.fn("AgentLink.lookUp")(function* (code) {
      return yield* agentService.lookUp(yield* serviceUrl, code);
    }, Effect.provideContext(context)),
    connect,
    disconnect,
    newPhoneCode,
  });
});

export const layer = Layer.effect(AgentLink, make);
