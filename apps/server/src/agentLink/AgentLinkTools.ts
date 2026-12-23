import { linkOriginIsFenced, type ThreadId } from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

import { agentLinkUrlConfig } from "../cloud/publicConfig.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/** The ones that only concern the task itself. */
const ALLOWED = new Set(["request_secret", "t3_background_wait", "t3_submit_output"]);

/**
 * In a build that belongs to an agent, keeps T3 Code's own tools from the work that comes in over
 * a link. T3 Code lets Claude call them without asking, and they read all of the user's threads,
 * drive their browser panel and merge their pull requests, so a task could simply ask for that.
 */
export const makeVisibility = Effect.gen(function* () {
  const isAgents = Option.isSome(yield* agentLinkUrlConfig);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const isFenced = yield* Cache.makeWith(
    Effect.fn("AgentLinkTools.isFenced")(function* (threadId: ThreadId) {
      const thread = yield* projections.getThreadShell(threadId).pipe(
        Effect.tapError((cause) => Effect.logError("Could not read a thread.", { cause })),
        Effect.orElseSucceed(() => null),
      );
      if (thread === null) {
        return yield* new McpSchema.InternalError({ message: "The calling thread is gone." });
      }
      return thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin);
    }),
    {
      capacity: 1_000,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  return Effect.fnUntraced(function* ({ target }: { readonly target: string }) {
    if (!isAgents || ALLOWED.has(target)) return true;
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    const thread = Option.getOrUndefined(scope)?.thread;
    return thread === undefined || !(yield* Cache.get(isFenced, thread.threadId));
  });
});
