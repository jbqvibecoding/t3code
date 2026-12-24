import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  secretRequestPageUrl,
  type ThreadId,
} from "@t3tools/contracts";
import {
  PHONE_DECISIONS,
  type PhoneApproval,
  type PhoneApprovalDetail,
  type PhoneSecretRequest,
  type PhoneTask,
} from "@t3tools/host-gateway/phoneApi";
import { structuredPatch } from "diff";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { TRUNCATION_MARKER } from "../orchestration-v2/WireProjection.ts";

/** As much as a phone still shows at once. */
const MAX_TEXT = 100_000;

type TurnItem<Type extends OrchestrationV2TurnItem["type"]> = Extract<
  OrchestrationV2TurnItem,
  { readonly type: Type }
>;
type Approval = TurnItem<"approval_request">;
const TOOL_CALLS = ["command_execution", "dynamic_tool", "file_change", "web_search"] as const;
type ToolCall = TurnItem<(typeof TOOL_CALLS)[number]>;

type PendingRequests = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "runtimeRequests" | "turnItems"
>;

const isToolCall = (item: OrchestrationV2TurnItem): item is ToolCall =>
  TOOL_CALLS.some((type) => type === item.type);

/** The tool calls under way, with those of the agent's helpers, whose threads are their own. */
const readToolCalls = Effect.fn("AgentLinkPhones.readToolCalls")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const calls: Array<ToolCall> = [];
  const threadIds = [threadId];
  for (const id of threadIds) {
    const { subagents, turnItems } = yield* threads.getThreadRecords(
      id,
      ["subagents", "turnItems"],
      {
        turnItemStatuses: ["running"],
        turnItemTypes: TOOL_CALLS,
      },
    );
    calls.push(...turnItems.filter(isToolCall));
    for (const { childThreadId, status } of subagents) {
      if (childThreadId !== null && status === "running") threadIds.push(childThreadId);
    }
  }
  return calls;
});

const isAbout = (approval: Approval, call: ToolCall) => {
  const asked = approval.nativeItemRef?.nativeId;
  const own = call.nativeItemRef?.nativeId;
  if (!asked || !own) return false;
  return (
    own === asked ||
    // ACP agents.
    own.endsWith(`:tool:${asked}`) ||
    // Codex names only the app, whose tools it calls one after another.
    call.toolSource?.key === asked.replace(/^mcp-elicitation:/, "mcp:")
  );
};

const encodeText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const argumentsOf = (input: unknown): Array<PhoneApprovalDetail> =>
  Object.entries(Predicate.isObject(input) ? input : { "": input }).map(([name, value]) => ({
    name,
    text: Predicate.isString(value) ? value : encodeText(value),
  }));

/** Line by line, as far as the agent says beforehand what it would write. */
const changeOf = ({ diffStr, oldStr = "", newStr }: TurnItem<"file_change">) => {
  if (diffStr !== undefined || newStr === undefined) return diffStr;
  const patch = structuredPatch("", "", oldStr, newStr, undefined, undefined, {
    context: 3,
    maxEditLength: 1_000,
  });
  // The other lines all begin with a sign or a space, and this one only tells how the text ends.
  const isNote = (line: string) => line.startsWith("\\");
  return (
    patch?.hunks.flatMap(({ lines }) => lines.filter((line) => !isNote(line))).join("\n") ?? newStr
  );
};

/**
 * What exactly is asked. An agent's own words for it can be a summary, or cut, so where the call
 * itself is at hand that is what the user gets to see.
 */
function describe(
  approval: Approval,
  call: ToolCall | undefined,
): Pick<PhoneApproval, "kind" | "text" | "details"> {
  const { requestKind: kind, prompt: text = "" } = approval;
  switch (call?.type) {
    case "web_search":
      return { kind: "web", text: call.patterns?.join("\n") ?? text, details: [] };
    case "file_change": {
      const change = changeOf(call);
      const isCut = change?.endsWith(TRUNCATION_MARKER) === true;
      return {
        kind,
        text,
        details:
          change === undefined
            ? []
            : [{ text: isCut ? change.slice(0, -TRUNCATION_MARKER.length) : change, isCut }],
      };
    }
    case "dynamic_tool": {
      const details = argumentsOf(call.input);
      if (kind === "command") return { kind: "tool", text: call.toolName ?? text, details };
      const [only] = details;
      return kind === "file-read" && only !== undefined && details.length === 1
        ? { kind, text: only.text, details: [] }
        : { kind, text, details };
    }
    default:
      return { kind, text, details: [] };
  }
}

function approvalOf(
  request: PendingRequests["runtimeRequests"][number],
  approval: Approval,
  calls: ReadonlyArray<ToolCall>,
): PhoneApproval {
  const { appName, options, reason } = approval;
  const { kind, text, details } = describe(approval, calls[0]);
  const length = details.reduce((sum, detail) => sum + detail.text.length, text.length);
  const isWhole =
    length > 0 &&
    length <= MAX_TEXT &&
    // Without the call there is no telling whether the agent cut its words for it.
    (calls.length === 0 ? !text.endsWith("...") : calls.length === 1);
  return {
    id: request.id,
    kind,
    text: text.slice(0, MAX_TEXT),
    details: isWhole ? details : [],
    reason,
    app: appName ?? calls[0]?.toolSource?.name,
    isWhole,
    decisions: PHONE_DECISIONS.filter(
      (decision) =>
        request.responseCapability.type === "live" &&
        (options === undefined || options.some((option) => option.decision === decision)) &&
        (isWhole || decision === "decline"),
    ),
  };
}

/** What a phone gets to see of the pending approvals. `calls` are the tool calls under way. */
export const approvalsOf = (
  { runtimeRequests, turnItems }: Omit<PendingRequests, "runs">,
  calls: ReadonlyArray<ToolCall>,
): ReadonlyArray<PhoneApproval> =>
  runtimeRequests.flatMap((request) => {
    const approval = turnItems.findLast(
      (item): item is Approval => item.type === "approval_request" && item.requestId === request.id,
    );
    // Without one it is a question, or its text is still on the way.
    if (approval === undefined) return [];
    const own = calls.filter((call) => isAbout(approval, call));
    return [approvalOf(request, approval, own)];
  });

const secretsOf = ({
  runs,
  turnItems,
}: Omit<PendingRequests, "runtimeRequests">): ReadonlyArray<PhoneSecretRequest> =>
  turnItems.flatMap((item) => {
    if (item.type !== "secret_request" || item.secretStatus !== "pending") return [];
    const run = runs.find(({ id }) => id === item.runId);
    if (run === undefined || ThreadManagement.isTerminalRunStatus(run.status)) return [];
    const { delivery, id, label, placeholder, reason, url } = item;
    const fields = item.fields ?? [{ name: "", label, placeholder }];
    return [
      {
        id,
        label,
        reason,
        url: url === undefined ? undefined : secretRequestPageUrl(url)?.href,
        agentCanRead: delivery === "file",
        fields: fields.map(({ secret, ...field }) => ({ ...field, isSecret: secret !== false })),
      },
    ];
  });

/** All that a task waits on its user for, apart from questions, which the chat takes. */
export const readWaitingRequests = Effect.fn("AgentLinkPhones.readWaitingRequests")(function* (
  threadId: ThreadId,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const pending = yield* threads.getThreadRecords(
    threadId,
    ["runs", "runtimeRequests", "turnItems"],
    {
      runtimeRequestStatuses: ["pending"],
      turnItemTypes: ["approval_request", "secret_request"],
    },
  );
  const calls = pending.runtimeRequests.length === 0 ? [] : yield* readToolCalls(threadId);
  return {
    approvals: approvalsOf(pending, calls),
    secrets: secretsOf(pending),
  } satisfies Omit<PhoneTask, "files">;
});
