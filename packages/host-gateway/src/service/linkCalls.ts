import type { FetchLike } from "@modelcontextprotocol/client";
import type * as z from "zod";

import { hostFetch } from "../hostFetch.ts";

/** Why a linked computer did not do what it was asked. */
export type LinkTrouble =
  | "unreachable"
  /** Its user removed the phone, or it belongs to another computer. */
  | "not_paired"
  /** There is no such task or file, or a pairing code is wrong, used or too old. */
  | "unknown"
  /** The request was settled before, or takes no such answer. */
  | "not_taken";

export class LinkCallError extends Error {
  override readonly name = "LinkCallError";
  readonly trouble: LinkTrouble;

  constructor(trouble: LinkTrouble, options?: ErrorOptions) {
    super(`The computer did not do what it was asked: ${trouble}.`, options);
    this.trouble = trouble;
  }
}

const TIMEOUT_MS = 20_000;

const TROUBLES: Readonly<Record<number, LinkTrouble>> = {
  400: "not_taken",
  401: "not_paired",
  404: "unknown",
  409: "not_taken",
};

/** Asks a linked computer for what is not its agents' business, and so does not go through MCP. */
export class LinkCalls {
  readonly #host: string;
  readonly #fetch: FetchLike;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(host: string, fetch: FetchLike, headers: Readonly<Record<string, string>> = {}) {
    this.#host = host;
    this.#fetch = fetch;
    this.#headers = headers;
  }

  ask<Answer>(path: string, body: object, expected: z.ZodType<Answer>): Promise<Answer> {
    const limit = AbortSignal.timeout(TIMEOUT_MS);
    return this.#call(hostFetch(this.#host, this.#fetch), path, body, limit, async (response) => {
      const text = await response.text();
      return expected.parse(text === "" ? undefined : JSON.parse(text));
    });
  }

  /**
   * Leaves the reading to the caller, because a file can have any size. The computer keeps it open
   * until all is read, the answer is cancelled, or `signal` says that whoever asked has gone.
   */
  async open(path: string, body: object, signal: AbortSignal): Promise<Response> {
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), TIMEOUT_MS);
    const either = AbortSignal.any([limit.signal, signal]);
    try {
      return await this.#call(this.#fetch, path, body, either, async (response) => response);
    } finally {
      clearTimeout(timer);
    }
  }

  async #call<Result>(
    fetch: FetchLike,
    path: string,
    body: object,
    signal: AbortSignal,
    read: (response: Response) => Promise<Result>,
  ): Promise<Result> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.#host), {
        method: "POST",
        headers: { ...this.#headers, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (response.ok) return await read(response);
      await response.body?.cancel();
    } catch (cause) {
      throw new LinkCallError("unreachable", { cause });
    }
    throw new LinkCallError(TROUBLES[response.status] ?? "unreachable");
  }
}
