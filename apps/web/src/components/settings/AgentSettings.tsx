import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DesktopBackgroundState, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { m } from "../../i18n/messages";
import { agentLinkEnvironment, agentLinkStateAtom } from "../../state/agentLink";
import {
  desktopBackgroundAtom,
  desktopBackgroundBridge,
  refreshDesktopBackground,
} from "../../state/desktopBackground";
import { useEnvironmentQuery } from "../../state/query";
import { AddPhone } from "../agentLink/AddPhone";
import { AgentCodeForm } from "../agentLink/AgentCodeForm";
import { type AgentLink, AgentLinkStatus } from "../agentLink/AgentLinkStatus";
import { useAgentLinkCommand } from "../agentLink/useAgentLinkCommand";
import { Button, InlineButton } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The agent that hands tasks to this computer, and the phones that approve them. */
export function AgentSettingsPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { data, error } = useEnvironmentQuery(agentLinkStateAtom(environmentId), useMessages());
  const link = data?.link ?? null;
  return (
    <SettingsPageContainer>
      <SettingsSection
        title={gt`Your agent`}
        headerAction={
          <Button size="sm" variant="outline" render={<Link to="/welcome" />}>
            <T>Setup guide</T>
          </Button>
        }
      >
        {error === null ? null : (
          <p role="alert" className="px-4 py-3 text-sm text-destructive">
            {error}
          </p>
        )}
        {data === null ? null : link === null ? (
          <SettingsRow
            id={setting("agent-link").id}
            title={gt`Not connected`}
            description={
              <T>
                Ask your agent in the chat to connect this computer. Then open the link it sends on
                this computer, or enter the code here.
              </T>
            }
          >
            <div className="py-3">
              <AgentCodeForm environmentId={environmentId} />
            </div>
          </SettingsRow>
        ) : (
          <>
            <ConnectedAgentRow environmentId={environmentId} link={link} />
            {link.connection === "refused" || link.connection === "update_required" ? null : (
              <SettingsRow
                {...setting("agent-link-phones")}
                description={
                  <T>
                    Before anything on this computer is changed, you get a link in the chat to
                    approve it. That works only on a phone you add here. Remove a phone in{" "}
                    <InlineButton render={<Link to="/settings/access" />}>
                      Sharing & access
                    </InlineButton>
                    .
                  </T>
                }
              >
                <AddPhone environmentId={environmentId} phones={link.phones} />
              </SettingsRow>
            )}
          </>
        )}
      </SettingsSection>
      <BackgroundSection />
    </SettingsPageContainer>
  );
}

function ConnectedAgentRow({
  environmentId,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: AgentLink;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const disconnect = useAgentLinkCommand(agentLinkEnvironment.disconnect, environmentId);
  const ask = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Disconnect from ${{ agent: link.agentName }}?\nIt can no longer reach this computer, and the phones you added can no longer approve anything. Tasks it already started stay here.`,
      { variant: "destructive" },
    );
    if (confirmed) await disconnect.run(null);
  };
  return (
    <SettingsRow
      id={setting("agent-link").id}
      title={link.agentName}
      status={
        <>
          <AgentLinkStatus link={link} />
          {disconnect.error === null ? null : (
            <p role="alert" className="mt-1 text-destructive">
              {disconnect.error}
            </p>
          )}
        </>
      }
      control={
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={disconnect.pending}
          onClick={() => void ask()}
        >
          <T context="verb, ends the connection to the user's agent">Disconnect</T>
        </Button>
      }
    >
      {link.connection === "refused" ? (
        <div className="py-3">
          <AgentCodeForm environmentId={environmentId} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function BackgroundSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const state = useEnvironmentQuery(desktopBackgroundAtom).data;
  const [pending, setPending] = useState(false);
  const bridge = desktopBackgroundBridge();
  if (bridge === undefined || state === null) return null;

  const change = async (run: Promise<DesktopBackgroundState>) => {
    setPending(true);
    const next = await run.catch((cause: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't change this setting.`,
          description: thrownErrorMessage(cause, m) ?? undefined,
        }),
      );
      return null;
    });
    refreshDesktopBackground();
    setPending(false);
    return next;
  };
  const setOpenAtLogin = async (enabled: boolean) => {
    const next = await change(bridge.setOpenAtLogin(enabled));
    if (next === null || next.openAtLogin === enabled) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Your system did not allow this`,
        description: gt`Allow it under the login items in your system's settings.`,
      }),
    );
  };

  return (
    <SettingsSection title={gt`When the window is closed`}>
      <SettingsRow
        {...setting("agent-keep-running")}
        description={gt`Closing the window leaves the app on, so your agent can still reach this computer. To end it, quit it from its icon next to the clock.`}
        control={
          <Switch
            checked={state.keepRunning}
            disabled={pending}
            aria-label={gt`Stay on in the background`}
            onCheckedChange={(enabled) => void change(bridge.setKeepRunning(enabled))}
          />
        }
      />
      <SettingsRow
        {...setting("agent-open-at-login")}
        description={gt`The app opens by itself in the background when you sign in to this computer.`}
        control={
          <Switch
            checked={state.openAtLogin}
            disabled={pending}
            aria-label={gt`Open at sign-in`}
            onCheckedChange={(enabled) => void setOpenAtLogin(enabled)}
          />
        }
      />
    </SettingsSection>
  );
}
