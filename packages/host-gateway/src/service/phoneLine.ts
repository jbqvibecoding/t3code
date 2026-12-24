import type { FetchLike } from "@modelcontextprotocol/client";
import * as z from "zod";

import { PHONE_DECISIONS, PHONE_PATHS, type PhoneDecision, type PhoneTask } from "../phoneApi.ts";
import { LinkCalls } from "./linkCalls.ts";
import { Files } from "./taskFiles.ts";

/** The one that a page was opened on. */
export interface Phone {
  /** What its computer knows it by. The service only passes it on. */
  readonly token: string | undefined;
  readonly userAgent: string | undefined;
}

const Text = z.string().optional();
const Done = z.void();
const Paired = z.object({ token: z.string() });
/** A newer computer may know more decisions, which this service has no button for. */
const Waiting: z.ZodType<PhoneTask> = z.object({
  approvals: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      text: z.string(),
      details: z.array(z.object({ name: Text, text: z.string(), isCut: z.boolean().optional() })),
      reason: Text,
      app: Text,
      isWhole: z.boolean(),
      decisions: z
        .array(z.string())
        .transform((offered) => PHONE_DECISIONS.filter((decision) => offered.includes(decision))),
    }),
  ),
  secrets: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      reason: z.string(),
      url: z
        .url({ protocol: /^https?$/ })
        .optional()
        .catch(undefined),
      agentCanRead: z.boolean(),
      fields: z.array(
        z.object({ name: z.string(), label: z.string(), placeholder: Text, isSecret: z.boolean() }),
      ),
    }),
  ),
  files: Files,
});

/** What a phone's page asks of its computer. The service keeps nothing of it. */
export class PhoneLine {
  readonly #calls: LinkCalls;

  constructor(host: string, fetch: FetchLike, { token, userAgent }: Phone) {
    this.#calls = new LinkCalls(host, fetch, {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(userAgent === undefined ? {} : { "user-agent": userAgent }),
    });
  }

  /** The token that the computer knows this phone by from now on. It takes each code once. */
  async pair(code: string): Promise<string> {
    return (await this.#calls.ask(PHONE_PATHS.pair, { code }, Paired)).token;
  }

  waiting(threadId: string): Promise<PhoneTask> {
    return this.#calls.ask(PHONE_PATHS.task, { threadId }, Waiting);
  }

  decide(threadId: string, requestId: string, decision: PhoneDecision): Promise<void> {
    return this.#calls.ask(PHONE_PATHS.approval, { threadId, requestId, decision }, Done);
  }

  /** Null when the user gives none. */
  giveSecret(
    threadId: string,
    itemId: string,
    values: Readonly<Record<string, string>> | null,
  ): Promise<void> {
    return this.#calls.ask(PHONE_PATHS.secret, { threadId, itemId, values }, Done);
  }

  file(threadId: string, path: string, signal: AbortSignal): Promise<Response> {
    return this.#calls.open(PHONE_PATHS.file, { threadId, path }, signal);
  }
}
