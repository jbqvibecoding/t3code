import type { AgentLinkParties, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { agentLinkEnvironment, agentLinkStateAtom } from "../../state/agentLink";
import { useEnvironmentQuery } from "../../state/query";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { useAgentLinkCommand } from "./useAgentLinkCommand";

export interface AgentInvitation extends AgentLinkParties {
  readonly code: string;
}

/**
 * Asks before this computer is connected. Anyone can send a link with a code of their own, so the
 * account it leads to is what the user has to see here.
 */
export function ConnectAgentDialog({
  environmentId,
  invitation,
  onConnected,
  onClosed,
}: {
  readonly environmentId: EnvironmentId;
  readonly invitation: AgentInvitation;
  readonly onConnected?: () => void;
  readonly onClosed: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(true);
  const { data } = useEnvironmentQuery(agentLinkStateAtom(environmentId), useMessages());
  const connect = useAgentLinkCommand(agentLinkEnvironment.connect, environmentId);
  const { agentName, accountName, code } = invitation;
  const replaced = data?.link ?? null;

  const accept = async () => {
    if ((await connect.run({ code })) === undefined) return;
    setOpen(false);
    onConnected?.();
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !connect.pending) setOpen(false);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Connect this computer to ${{ agent: agentName }}?`}</AlertDialogTitle>
          <div className="my-2 rounded-lg border bg-muted/40 px-4 py-3 text-left">
            <p className="text-xs text-muted-foreground">
              <T>Connects to this account</T>
            </p>
            <p className="text-base font-semibold wrap-anywhere">{accountName}</p>
            <p className="text-xs text-muted-foreground">
              <T>Stop here if it is not yours.</T>
            </p>
          </div>
          <AlertDialogDescription render={<div />}>
            <p>{gt`Once connected, ${{ agent: agentName }}:`}</p>
            <ul className="mt-1 list-disc space-y-1 ps-5 text-left">
              <li>
                <T>
                  can start tasks on this computer, add to them and stop them, but only its own.
                </T>
              </li>
              <li>
                <T>
                  cannot change anything here without your approval, and cannot give that approval
                  itself.
                </T>
              </li>
              <li>
                <T>does not see your own conversations and settings in this app.</T>
              </li>
            </ul>
            {replaced === null ? null : (
              <p className="mt-3">
                {gt`This replaces the connection to the account ${{ account: replaced.accountName }}. Phones have to be added again.`}
              </p>
            )}
          </AlertDialogDescription>
          {connect.error === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {connect.error}
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={connect.pending} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button disabled={connect.pending} onClick={() => void accept()}>
            {connect.pending
              ? gt`Connecting…`
              : gt({ context: "verb, connects this computer to the user's agent" })`Connect`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
