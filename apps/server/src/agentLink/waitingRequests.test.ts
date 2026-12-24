import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { PHONE_DECISIONS } from "@t3tools/host-gateway/phoneApi";
import { assert, it } from "@effect/vitest";

import { approvalsOf } from "./waitingRequests.ts";

const mail = { to: "boss@example.com", body: `${"A long mail. ".repeat(100)}The end.` };

/** Only what the phone's page depends on. */
const record = (nativeId: string, fields: object) =>
  ({ ...fields, nativeItemRef: { nativeId } }) as never;
const sendMail = (nativeId: string) =>
  record(nativeId, {
    type: "dynamic_tool",
    toolName: "mail.send_mail",
    toolSource: { type: "mcp", key: "mcp:mail", name: "mail" },
    input: mail,
  });

const approvalSeen = (approval: OrchestrationV2TurnItem, calls: ReadonlyArray<never>) => {
  const seen = approvalsOf(
    {
      runtimeRequests: [{ id: "request", responseCapability: { type: "live" } } as never],
      turnItems: [approval],
    },
    calls,
  );
  assert.lengthOf(seen, 1);
  return seen[0]!;
};

// Claude Code puts 400 characters of the arguments in its question, and Codex none of them.
const claudeAsks = record("toolu_1", {
  type: "approval_request",
  requestId: "request",
  requestKind: "command",
  prompt: `mcp__mail__send_mail: ${JSON.stringify(mail).slice(0, 400)}...`,
});
const codexAsks = record("mcp-elicitation:mail", {
  type: "approval_request",
  requestId: "request",
  requestKind: "mcp-elicitation",
  prompt: 'Allow the mail MCP server to run tool "send_mail"?',
});
const other = record("toolu_2", { type: "command_execution", input: "ls" });

it("shows a phone everything that a tool would be called with", () => {
  for (const approval of [
    approvalSeen(claudeAsks, [other, sendMail("toolu_1")]),
    approvalSeen(codexAsks, [other, sendMail("call_1")]),
  ]) {
    assert.deepEqual(approval.details, [
      { name: "to", text: mail.to },
      { name: "body", text: mail.body },
    ]);
    assert.deepEqual(approval.decisions, PHONE_DECISIONS);
  }
});

it("lets a phone only decline what it cannot show in full", () => {
  const huge = record("toolu_1", { type: "dynamic_tool", input: { body: "x".repeat(200_000) } });
  for (const approval of [
    // Its call is not there, or it could be either of two.
    approvalSeen(claudeAsks, []),
    approvalSeen(codexAsks, [sendMail("call_1"), sendMail("call_2")]),
    approvalSeen(claudeAsks, [huge]),
  ]) {
    assert.isFalse(approval.isWhole);
    assert.deepEqual(approval.decisions, ["decline"]);
  }
});
