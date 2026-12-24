import { createFileRoute, Navigate } from "@tanstack/react-router";

import { AgentSettingsPanel } from "../components/settings/AgentSettings";
import { useAgentsComputerId } from "../state/agentLink";
import { usePrimaryEnvironment } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/agent")({
  component: AgentSettingsRoute,
});

function AgentSettingsRoute() {
  const environmentId = useAgentsComputerId();
  const reported = usePrimaryEnvironment()?.serverConfig != null;
  if (environmentId !== null) return <AgentSettingsPanel environmentId={environmentId} />;
  return reported ? <Navigate to="/settings/general" replace /> : null;
}
