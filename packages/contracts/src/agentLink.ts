import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** The agent that hands a computer its work, and whose account there. Its user checks both. */
export const AgentLinkParties = Schema.Struct({
  agentName: TrimmedNonEmptyString,
  accountName: TrimmedNonEmptyString,
});
export type AgentLinkParties = typeof AgentLinkParties.Type;

export const AgentLinkConnection = Schema.Literals([
  "connecting",
  "connected",
  /** The agent's service does not know this computer any more: it was removed there. */
  "refused",
  /** The agent's service needs a newer version of this program. */
  "update_required",
]);
export type AgentLinkConnection = typeof AgentLinkConnection.Type;

export const AgentLinkState = Schema.Struct({
  link: Schema.NullOr(
    Schema.Struct({
      ...AgentLinkParties.fields,
      connection: AgentLinkConnection,
      /** How many phones can approve what the agent's tasks ask for. */
      phones: NonNegativeInt,
    }),
  ),
});
export type AgentLinkState = typeof AgentLinkState.Type;

/** What the user got from their agent, as they typed it. It connects one computer, once. */
export const AgentLinkCodeInput = Schema.Struct({
  code: TrimmedNonEmptyString.check(Schema.isMaxLength(50)),
});
export type AgentLinkCodeInput = typeof AgentLinkCodeInput.Type;

/**
 * Pairs one phone, once. Whoever holds the phone can then approve what the agent's tasks ask for,
 * so this is only ever shown at the computer.
 */
export const AgentLinkPhoneCode = Schema.Struct({
  /** The page of the agent's service that takes the code, with the code in it. */
  url: Schema.String,
  /** For typing it there instead. */
  code: Schema.String,
  expiresAt: Schema.DateTimeUtc,
});
export type AgentLinkPhoneCode = typeof AgentLinkPhoneCode.Type;

export const AgentLinkErrorReason = Schema.Literals([
  /** This build belongs to no agent. */
  "unavailable",
  /** It belongs to one, but this computer is not connected to it. */
  "not_connected",
  /** Wrong, used or too old. */
  "code_unknown",
  "unreachable",
  /** This computer could not keep or read what the link needs. */
  "storage",
]);
export type AgentLinkErrorReason = typeof AgentLinkErrorReason.Type;

/** Why this computer could not be connected to its user's agent, or disconnected from it. */
export class AgentLinkError extends Schema.TaggedError<AgentLinkError>()(
  "AgentLinkError",
  {
    reason: AgentLinkErrorReason,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
  { httpApiStatus: 422 },
) {}
