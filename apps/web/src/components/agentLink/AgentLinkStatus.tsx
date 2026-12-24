import type { AgentLinkState } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { ConnectionStatusDot } from "../ConnectionStatusDot";

export type AgentLink = NonNullable<AgentLinkState["link"]>;

/** Whose tasks may come to this computer, whether they can now, and what to do when they cannot. */
export function AgentLinkStatus({ link }: { readonly link: AgentLink }) {
  const gt = useGT();
  const { agentName: agent, accountName: account, connection } = link;
  return (
    <div className="space-y-0.5 text-xs text-muted-foreground">
      <p className="wrap-anywhere">{gt`Account: ${{ account }}`}</p>
      <p className="flex items-center gap-1.5">
        <ConnectionStatusDot
          dotClassName={
            connection === "connected"
              ? "bg-success"
              : connection === "connecting"
                ? "bg-warning"
                : "bg-destructive"
          }
        />
        {connection === "connected" ? (
          <T context="state of the connection to the user's agent">Connected</T>
        ) : connection === "connecting" ? (
          <T context="state of the connection to the user's agent">Connecting…</T>
        ) : connection === "refused" ? (
          gt`${{ agent }} no longer knows this computer. Ask it in the chat for a new link.`
        ) : (
          gt`This app is too old for ${{ agent }}. Update it to connect again.`
        )}
      </p>
    </div>
  );
}
