import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AgentLinkError, type AgentLinkErrorReason, type EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, useMessages } from "gt-react";
import { useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { agentLinkStateAtom } from "../../state/agentLink";
import { useAtomCommand } from "../../state/use-atom-command";

const isAgentLinkError = Schema.is(AgentLinkError);

const WHAT_TO_DO: Readonly<Record<AgentLinkErrorReason, string>> = {
  unavailable: msg("This app belongs to no agent."),
  not_connected: msg("This computer is not connected to your agent."),
  code_unknown: msg(
    "This code is mistyped, older than 24 hours, or was used already. Ask your agent for a new link.",
  ),
  unreachable: msg("Your agent did not answer. Check your internet connection and try again."),
  storage: msg("This computer could not save the connection. Check that its disk is not full."),
};

export const agentLinkErrorText = (error: unknown, m: MessageResolver) =>
  isAgentLinkError(error)
    ? m(WHAT_TO_DO[error.reason])
    : (thrownErrorMessage(error, m) ?? m(msg("Something went wrong. Try again.")));

/** Runs one of the commands on the link to the agent, and says what to do if it fails. */
export function useAgentLinkCommand<Input, Output, Failure>(
  command: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: Input },
    Output,
    Failure
  >,
  environmentId: EnvironmentId,
) {
  const m = useMessages();
  const execute = useAtomCommand(command, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (input: Input): Promise<Output | undefined> => {
    setPending(true);
    setError(null);
    const result = await execute({ environmentId, input });
    setPending(false);
    if (result._tag === "Success") {
      appAtomRegistry.refresh(agentLinkStateAtom(environmentId));
      return result.value;
    }
    if (!isAtomCommandInterrupted(result)) {
      setError(agentLinkErrorText(squashAtomCommandFailure(result), m));
    }
    return undefined;
  };
  return { run, pending, error };
}
