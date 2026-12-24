import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  EnvironmentHttpApi,
  mcpClientScopes,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { requireEnvironmentScope } from "../auth/http.ts";
import * as AgentLink from "./AgentLink.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "agentLink",
  Effect.fnUntraced(function* (handlers) {
    const agentLink = yield* AgentLink.AgentLink;
    return handlers
      .handle(
        "state",
        Effect.fn("environment.agentLink.state")(function* () {
          yield* requireEnvironmentScope(AuthAccessReadScope);
          return yield* agentLink.state;
        }),
      )
      .handle(
        "lookup",
        Effect.fn("environment.agentLink.lookup")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* agentLink.lookUp(payload.code);
        }),
      )
      .handle(
        "connect",
        Effect.fn("environment.agentLink.connect")(function* ({ payload }) {
          // Connecting gives the agent a session here, so it takes all that this session carries.
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* Effect.forEach(mcpClientScopes("approval-required"), requireEnvironmentScope);
          return yield* agentLink.connect(payload.code);
        }),
      )
      .handle(
        "disconnect",
        Effect.fn("environment.agentLink.disconnect")(function* () {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* agentLink.disconnect;
        }),
      )
      .handle(
        "phoneCode",
        Effect.fn("environment.agentLink.phoneCode")(function* () {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          // The phone's sign-in has no scope of its own, but it answers for the user in tasks.
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* agentLink.newPhoneCode;
        }),
      );
  }),
).pipe(Layer.provide(AgentLink.layer));
