import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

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
  /** False when this build belongs to no agent, and so has nothing to connect to. */
  available: Schema.Boolean,
  link: Schema.NullOr(
    Schema.Struct({ ...AgentLinkParties.fields, connection: AgentLinkConnection }),
  ),
});
export type AgentLinkState = typeof AgentLinkState.Type;

/** What the user got from their agent, as they typed it. It connects one computer, once. */
export const AgentLinkCodeInput = Schema.Struct({
  code: TrimmedNonEmptyString.check(Schema.isMaxLength(50)),
});
export type AgentLinkCodeInput = typeof AgentLinkCodeInput.Type;

export const AgentLinkErrorReason = Schema.Literals([
  /** This build belongs to no agent. */
  "unavailable",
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
