import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "../../env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { completeOnboarding } from "../../onboarding/firstRun";
import { agentLinkStateAtom } from "../../state/agentLink";
import { desktopBackgroundAtom } from "../../state/desktopBackground";
import { useEnvironmentQuery } from "../../state/query";
import { AgentsSection, useWelcomeAgents, WelcomeSection } from "../onboarding/WelcomePage";
import { Button, InlineButton } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { AddPhone } from "./AddPhone";
import { AgentCodeForm } from "./AgentCodeForm";
import { AgentLinkStatus } from "./AgentLinkStatus";
import { ForkNotice } from "./ForkNotice";

/** What the user's agent can hand tasks to. Only these were tried out with approvals on a phone. */
const WORKER_DRIVERS = ["claudeAgent", "codex"];

/**
 * First-run page of an app that belongs to the user's agent: connect to the agent, set up what does
 * the work, and pair the phone that approves it.
 */
export function AgentWelcomePage({
  environmentId,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(agentLinkStateAtom(environmentId), useMessages());
  const { readyCount } = useWelcomeAgents(environmentId, WORKER_DRIVERS);
  const background = useEnvironmentQuery(desktopBackgroundAtom).data;
  const [finishing, setFinishing] = useState(false);

  const link = data?.link ?? null;
  const connected = link !== null && link.connection !== "refused";
  const step = !connected
    ? "connect"
    : readyCount === 0
      ? "install"
      : link.phones === 0
        ? "phone"
        : "done";

  const finish = async () => {
    setFinishing(true);
    try {
      await completeOnboarding();
    } catch {
      setFinishing(false);
      toastManager.add({
        type: "error",
        title: gt`Could not finish setup`,
        description: gt`Your settings could not be saved. Try again.`,
      });
      return;
    }
    onDone();
  };

  const [bright, muted] = {
    connect: [gt`Connect your agent.`, gt`Then set up Claude Code and your phone.`],
    install: [gt`Connected.`, gt`Now set up Claude Code or Codex.`],
    phone: [gt`Almost done.`, gt`Now add the phone you approve with.`],
    done: [gt`You're set.`, gt`Now give your agent a task in the chat.`],
  }[step];

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          {data === null && error === null ? null : (
            <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pt-12 pb-8 sm:pt-20">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                {bright} <span className="text-muted-foreground">{muted}</span>
              </h1>
              <div className="mt-10 border-t border-border/60">
                <WelcomeSection title={gt({ context: "step of the setup" })`Connect`}>
                  {error === null ? null : (
                    <p role="alert" className="py-2.5 text-sm text-destructive">
                      {error}
                    </p>
                  )}
                  {link === null ? null : (
                    <div className="space-y-0.5 py-2">
                      <p className="text-sm font-medium wrap-anywhere text-foreground">
                        {link.agentName}
                      </p>
                      <AgentLinkStatus link={link} />
                    </div>
                  )}
                  {connected ? null : (
                    <div className="space-y-4 py-2">
                      <p className="text-sm text-muted-foreground">
                        <T>
                          Ask your agent in the chat to connect this computer. Then open the link it
                          sends on this computer, or enter the code here.
                        </T>
                      </p>
                      <AgentCodeForm environmentId={environmentId} />
                    </div>
                  )}
                </WelcomeSection>
                {connected ? (
                  <AgentsSection
                    environmentId={environmentId}
                    label={gt`this computer`}
                    isPrimary
                    setupInstanceId={undefined}
                    onImportSourceEnabled={() => undefined}
                    only={{
                      title: gt({ context: "step of the setup" })`Install`,
                      intro: (
                        <p className="py-2.5 text-sm text-muted-foreground">
                          <T>
                            Claude Code or Codex does the work on this computer, with your own
                            account. One is enough.
                          </T>
                        </p>
                      ),
                      drivers: WORKER_DRIVERS,
                    }}
                  />
                ) : (
                  <WelcomeSection title={gt({ context: "step of the setup" })`Install`}>
                    <LaterStep>
                      <T>Claude Code or Codex, once this computer is connected</T>
                    </LaterStep>
                  </WelcomeSection>
                )}
                <WelcomeSection title={gt({ context: "step of the setup" })`Phone`}>
                  {connected && readyCount > 0 ? (
                    <>
                      <p className="pt-2.5 text-sm text-muted-foreground">
                        <T>
                          Before anything on this computer is changed, you get a link in the chat to
                          approve it. That works only on a phone you add here.
                        </T>
                      </p>
                      <AddPhone environmentId={environmentId} phones={link.phones} />
                    </>
                  ) : (
                    <LaterStep>
                      <T>The one you approve with, once Claude Code or Codex is ready</T>
                    </LaterStep>
                  )}
                </WelcomeSection>
              </div>
              <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
                {connected && readyCount > 0 ? null : (
                  <InlineButton tone="muted" disabled={finishing} onClick={() => void finish()}>
                    <T>Set up later</T>
                  </InlineButton>
                )}
                <Button
                  disabled={!connected || readyCount === 0 || finishing}
                  onClick={() => void finish()}
                >
                  {gt({ context: "verb, finishes setup" })`Done`}
                </Button>
              </div>
              <div className="mt-auto space-y-3 pt-12 leading-relaxed">
                {background?.keepRunning ? (
                  <p className="text-xs text-muted-foreground">
                    {background.openAtLogin
                      ? gt`You can close this window: the app stays on in the background, so your agent can reach this computer, and it opens by itself when you sign in. You can turn off both in Settings.`
                      : gt`You can close this window: the app stays on in the background, so your agent can reach this computer. You can turn this off in Settings.`}
                  </p>
                ) : null}
                <p className="text-2xs text-muted-foreground/70">
                  <ForkNotice />
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

function LaterStep({ children }: { readonly children: ReactNode }) {
  return <p className="py-2.5 text-sm text-muted-foreground/60">{children}</p>;
}
