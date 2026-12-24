import { ProviderSetupError, type ServerProvider } from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { agentLinkUrlConfig } from "../cloud/publicConfig.ts";

/**
 * Whether Codex only takes an OpenAI API key here. It does in a build that belongs to an agent:
 * OpenAI has not agreed to ChatGPT accounts in such an app.
 */
export const codexTakesOnlyApiKeys = Effect.gen(function* () {
  return Option.isSome(yield* agentLinkUrlConfig);
}).pipe(Effect.orDie);

/** Shows a Codex that uses a ChatGPT account as signed out, so that no task goes to it. */
export function withoutChatGptAccount(draft: ServerProviderDraft): ServerProviderDraft {
  if (draft.auth.type !== "chatgpt") return draft;
  const { usageLimits: _, ...rest } = draft;
  return {
    ...rest,
    status: "error",
    auth: { status: "unauthenticated" },
    models: [],
    message:
      "Codex is signed in with a ChatGPT account, which this app can't use yet. Sign in with an OpenAI API key instead. It replaces the ChatGPT sign-in of Codex on this computer.",
  };
}

/** Refuses sessions of a signed-out Codex, because a thread of the user's own starts regardless. */
export const refuseSignedOutSessions = (
  auth: ProviderAuthController,
  snapshot: {
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly refresh: Effect.Effect<ServerProvider>;
  },
): ProviderAuthController => ({
  ...auth,
  withAccess: Effect.fnUntraced(function* (task) {
    let current = yield* snapshot.getSnapshot;
    // Right after a start, nobody has looked at the account yet.
    if (current.status !== "ready" && current.auth.status === "unknown") {
      current = yield* snapshot.refresh;
    }
    if (current.auth.status === "unauthenticated") {
      return yield* new ProviderSetupError({
        instanceId: current.instanceId,
        operation: "session",
        detail: current.message ?? "Codex is not signed in.",
      });
    }
    return yield* task;
  }),
});
