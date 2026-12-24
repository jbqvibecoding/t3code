import { type AgentLinkCodeInput, AgentLinkError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import type { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand, createEnvironmentQueryAtomFamily } from "./runtime.ts";

const READ_TIMEOUT_MS = 8_000;
/** The computer first asks the agent's service, and gives that time to answer. */
const COMMAND_TIMEOUT_MS = 60_000;
/** Nothing announces a lost connection or a new phone, so whoever shows them asks again. */
const REFRESH_INTERVAL_MS = 2_000;

const isAgentLinkError = Schema.is(AgentLinkError);

const ask = <A, E, R>(
  input: Omit<
    Parameters<typeof executeConnectedEnvironmentHttpRequest<"agentLink", A, E, R>>[0],
    "group"
  >,
) =>
  executeConnectedEnvironmentHttpRequest({ ...input, group: "agentLink" }).pipe(
    // Wrapped otherwise, and its reason is what tells the user what to do.
    Effect.mapError((error) =>
      "cause" in error && isAgentLinkError(error.cause) ? error.cause : error,
    ),
  );

/** Connects a computer to the agent that its program belongs to, for clients that manage it. */
export function createAgentLinkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    state: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:agent-link-state",
      staleTimeMs: 0,
      refreshIntervalMs: REFRESH_INTERVAL_MS,
      execute: (_input: null) =>
        ask({
          method: "GET",
          url: (urls) => urls.state(),
          timeoutMs: READ_TIMEOUT_MS,
          request: ({ client, headers }) => client.state({ headers }),
        }),
    }),
    lookUp: createEnvironmentCommand(runtime, {
      label: "environment-data:server:agent-link-look-up",
      execute: (input: AgentLinkCodeInput) =>
        ask({
          method: "POST",
          url: (urls) => urls.lookup(),
          timeoutMs: COMMAND_TIMEOUT_MS,
          request: ({ client, headers }) => client.lookup({ headers, payload: input }),
        }),
    }),
    connect: createEnvironmentCommand(runtime, {
      label: "environment-data:server:agent-link-connect",
      execute: (input: AgentLinkCodeInput) =>
        ask({
          method: "POST",
          url: (urls) => urls.connect(),
          timeoutMs: COMMAND_TIMEOUT_MS,
          request: ({ client, headers }) => client.connect({ headers, payload: input }),
        }),
    }),
    disconnect: createEnvironmentCommand(runtime, {
      label: "environment-data:server:agent-link-disconnect",
      execute: (_input: null) =>
        ask({
          method: "POST",
          url: (urls) => urls.disconnect(),
          timeoutMs: COMMAND_TIMEOUT_MS,
          request: ({ client, headers }) => client.disconnect({ headers }),
        }),
    }),
    newPhoneCode: createEnvironmentCommand(runtime, {
      label: "environment-data:server:agent-link-phone-code",
      execute: (_input: null) =>
        ask({
          method: "POST",
          url: (urls) => urls.phoneCode(),
          timeoutMs: READ_TIMEOUT_MS,
          request: ({ client, headers }) => client.phoneCode({ headers }),
        }),
    }),
  };
}
