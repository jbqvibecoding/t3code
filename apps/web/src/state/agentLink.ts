import { createAgentLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/agent-link";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { usePrimaryEnvironment } from "./environments";

export const agentLinkEnvironment = createAgentLinkEnvironmentAtoms(connectionAtomRuntime);

export const agentLinkStateAtom = (environmentId: EnvironmentId) =>
  agentLinkEnvironment.state({ environmentId, input: null });

/** This computer, when its app belongs to an agent. T3 Code's own builds belong to none. */
export function useAgentsComputerId(): EnvironmentId | null {
  const primary = usePrimaryEnvironment();
  return primary?.serverConfig?.environment.capabilities.agentLink === true
    ? primary.environmentId
    : null;
}
