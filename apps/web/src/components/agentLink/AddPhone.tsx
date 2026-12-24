import type { AgentLinkPhoneCode, EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT } from "gt-react";
import { SmartphoneIcon } from "lucide-react";
import { useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { agentLinkEnvironment } from "../../state/agentLink";
import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";
import { useAgentLinkCommand } from "./useAgentLinkCommand";

/** Pairs phones, one after the other. `phones` is how many the computer knows. */
export function AddPhone({
  environmentId,
  phones,
}: {
  readonly environmentId: EnvironmentId;
  readonly phones: number;
}) {
  const gt = useGT();
  const newCode = useAgentLinkCommand(agentLinkEnvironment.newPhoneCode, environmentId);
  const [asked, setAsked] = useState<{
    readonly code: AgentLinkPhoneCode;
    readonly phones: number;
  } | null>(null);
  const ask = async () => {
    const code = await newCode.run(null);
    if (code !== undefined) setAsked({ code, phones });
  };
  // One phone more: it used the code.
  const code = asked !== null && phones <= asked.phones ? asked.code : null;

  return (
    <div className="space-y-3 py-2">
      {phones === 0 ? null : (
        <p className="flex items-center gap-2 text-sm text-foreground">
          <SmartphoneIcon className="size-4 text-success-foreground" />
          {gt`${plural(
            { count: phones },
            {
              one: part`${{ count: phones }} phone can approve.`,
              other: part`${{ count: phones }} phones can approve.`,
            },
          )}`}
        </p>
      )}
      {code === null ? (
        <Button
          size="sm"
          variant={phones === 0 ? "default" : "outline"}
          disabled={newCode.pending}
          onClick={() => void ask()}
        >
          {phones === 0 ? gt`Add a phone` : gt`Add another phone`}
        </Button>
      ) : (
        <PhoneCode code={code} pending={newCode.pending} onRenew={() => void ask()} />
      )}
      {newCode.error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {newCode.error}
        </p>
      )}
    </div>
  );
}

function PhoneCode({
  code,
  pending,
  onRenew,
}: {
  readonly code: AgentLinkPhoneCode;
  readonly pending: boolean;
  readonly onRenew: () => void;
}) {
  const gt = useGT();
  const expired = useDeadlinePassed(DateTime.toEpochMillis(code.expiresAt));
  if (expired) {
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
        <T>This code is too old.</T>
        <Button size="sm" variant="outline" disabled={pending} onClick={onRenew}>
          <T>New code</T>
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
      <div className="min-w-0 flex-1 basis-64 space-y-2 text-sm text-muted-foreground">
        <p className="text-foreground">
          <T>Scan this with the app on your phone that you chat with your agent in.</T>
        </p>
        <p>
          <T>
            The link to approve something opens in that app. If you also open links in your phone's
            browser, add the browser as well.
          </T>
        </p>
        <p>
          <T>The code works once, within 10 minutes.</T>
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-center gap-1.5">
        <div className="rounded-lg bg-white p-1.5">
          <QRCodeSvg
            value={code.url}
            size={148}
            level="M"
            marginSize={2}
            title={gt`Code to scan with your phone`}
          />
        </div>
        <code className="font-mono text-sm text-foreground select-text">
          {code.code.replaceAll(/(.{4})(?=.)/g, "$1-")}
        </code>
      </div>
    </div>
  );
}
