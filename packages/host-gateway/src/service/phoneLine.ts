import type { FetchLike } from "@modelcontextprotocol/client";
import * as z from "zod";

import { hostFetch } from "../hostFetch.ts";
import { PHONE_DECISIONS, PHONE_PATHS, type PhoneDecision, type PhoneTask } from "../phoneApi.ts";

/** Why a computer did not do what a phone asked. */
export type PhoneTrouble =
  | "unreachable"
  /** Its user removed the phone, or it belongs to another computer. */
  | "not_paired"
  /** There is no such task, or a pairing code is wrong, used or too old. */
  | "unknown"
  /** The request was settled before, or takes no such answer. */
  | "not_taken";

export class PhoneLineError extends Error {
  override readonly name = "PhoneLineError";
  readonly trouble: PhoneTrouble;

  constructor(trouble: PhoneTrouble, options?: ErrorOptions) {
    super(`The computer did not do what a phone asked: ${trouble}.`, options);
    this.trouble = trouble;
  }
}

/** The one that a page was opened on. */
export interface Phone {
  /** What its computer knows it by. The service only passes it on. */
  readonly token: string | undefined;
  readonly userAgent: string | undefined;
}

const TIMEOUT_MS = 20_000;

const TROUBLES: Readonly<Record<number, PhoneTrouble>> = {
  400: "not_taken",
  401: "not_paired",
  404: "unknown",
  409: "not_taken",
};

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
});

/** What a phone's page asks of its computer. The service keeps nothing of it. */
export class PhoneLine {
  readonly #host: string;
  readonly #fetch: FetchLike;
  readonly #phone: Phone;

  constructor(host: string, fetch: FetchLike, phone: Phone) {
    this.#host = host;
    this.#fetch = hostFetch(host, fetch);
    this.#phone = phone;
  }

  /** The token that the computer knows this phone by from now on. It takes each code once. */
  async pair(code: string): Promise<string> {
    return (await this.#ask(PHONE_PATHS.pair, { code }, Paired)).token;
  }

  waiting(threadId: string): Promise<PhoneTask> {
    return this.#ask(PHONE_PATHS.task, { threadId }, Waiting);
  }

  decide(threadId: string, requestId: string, decision: PhoneDecision): Promise<void> {
    return this.#ask(PHONE_PATHS.approval, { threadId, requestId, decision }, Done);
  }

  /** Null when the user gives none. */
  giveSecret(
    threadId: string,
    itemId: string,
    values: Readonly<Record<string, string>> | null,
  ): Promise<void> {
    return this.#ask(PHONE_PATHS.secret, { threadId, itemId, values }, Done);
  }

  async #ask<Answer>(path: string, body: object, expected: z.ZodType<Answer>): Promise<Answer> {
    const { token, userAgent } = this.#phone;
    let response: Response;
    try {
      response = await this.#fetch(new URL(path, this.#host), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(userAgent === undefined ? {} : { "user-agent": userAgent }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await response.text();
      if (response.ok) return expected.parse(text === "" ? undefined : JSON.parse(text));
    } catch (cause) {
      throw new PhoneLineError("unreachable", { cause });
    }
    throw new PhoneLineError(TROUBLES[response.status] ?? "unreachable");
  }
}
