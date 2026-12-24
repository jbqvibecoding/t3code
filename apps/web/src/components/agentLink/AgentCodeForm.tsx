import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { agentLinkEnvironment } from "../../state/agentLink";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { type AgentInvitation, ConnectAgentDialog } from "./ConnectAgentDialog";
import { useAgentLinkCommand } from "./useAgentLinkCommand";

const CODE_SHAPE = "XXXX-XXXX-XXXX";

/** Takes the code that the agent sent in the chat, for a computer that its link did not reach. */
export function AgentCodeForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const [invitation, setInvitation] = useState<AgentInvitation | null>(null);
  const lookUp = useAgentLinkCommand(agentLinkEnvironment.lookUp, environmentId);
  const code = typed.trim();

  const check = async () => {
    const parties = await lookUp.run({ code });
    if (parties !== undefined) setInvitation({ code, ...parties });
  };

  return (
    <>
      <form
        className="space-y-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void check();
        }}
      >
        <label htmlFor={inputId} className="block text-sm text-foreground">
          <T>Code from the chat</T>
        </label>
        <div className="flex max-w-sm items-center gap-2">
          <Input
            id={inputId}
            font="mono"
            placeholder={CODE_SHAPE}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={50}
            value={typed}
            aria-invalid={lookUp.error === null ? undefined : true}
            onValueChange={setTyped}
          />
          <Button type="submit" variant="outline" disabled={code === "" || lookUp.pending}>
            {lookUp.pending ? gt`Checking…` : gt`Continue`}
          </Button>
        </div>
        {lookUp.error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {lookUp.error}
          </p>
        )}
      </form>
      {invitation === null ? null : (
        <ConnectAgentDialog
          environmentId={environmentId}
          invitation={invitation}
          onConnected={() => setTyped("")}
          onClosed={() => setInvitation(null)}
        />
      )}
    </>
  );
}
