import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

import type { WaitingOn } from "../taskStore.ts";
import type { ComputerView, TaskView } from "./computers.ts";
import type { ServiceDatabase } from "./serviceDatabase.ts";

export type ComputerNoticeType =
  | "computer.connected"
  /** By its user, at the computer, or by not being seen for 30 days. Its tasks are gone too. */
  | "computer.disconnected"
  | "computer.offline"
  | "computer.online"
  | "computer.sign_in_ending"
  | "computer.sign_in_required";

/** What the agent is told, as its callback receives it. */
export type Notice =
  | {
      readonly type: "task.waiting";
      readonly userId: string;
      readonly task: TaskView;
      readonly waitingOn: WaitingOn;
    }
  | { readonly type: "task.finished"; readonly userId: string; readonly task: TaskView }
  | {
      readonly type: ComputerNoticeType;
      readonly userId: string;
      readonly computer: ComputerView;
    };

export interface NoticeDeliveryOptions {
  readonly database: ServiceDatabase;
  readonly callbackUrl: string;
  /** Signs each callback the Standard Webhooks way. */
  readonly callbackSecret: Uint8Array;
  readonly onError: (error: unknown) => void;
}

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 5 * 60_000;
const GIVE_UP_MS = 3 * 24 * 60 * 60_000;
const ANSWER_TIMEOUT_MS = 15_000;

export const signNotice = (secret: Uint8Array, id: string, timestamp: string, body: string) =>
  `v1,${NodeCrypto.createHmac("sha256", secret).update(`${id}.${timestamp}.${body}`).digest("base64")}`;

/**
 * Hands notices to the agent. Each is stored first, then sent until the agent answers 2xx, so an
 * agent that is down for a while gets all of them, and each user's in order.
 */
export class NoticeDelivery {
  readonly #options: NoticeDeliveryOptions;
  readonly #queues = new Map<string, Promise<void>>();
  readonly #closing = new AbortController();

  constructor(options: NoticeDeliveryOptions) {
    this.#options = options;
  }

  open(): void {
    for (const userId of this.#options.database.usersWithNotices()) this.#deliver(userId);
  }

  async close(): Promise<void> {
    this.#closing.abort();
    await Promise.all(this.#queues.values());
  }

  /** `news` names what happened. The same news again is not told again, and returns false. */
  tell(computerId: string, news: string, notice: Notice): boolean {
    const digest = NodeCrypto.createHash("sha256").update(`${computerId} ${news}`);
    const added = this.#options.database.addNotice({
      id: `msg_${digest.digest("base64url")}`,
      userId: notice.userId,
      computerId: notice.type === "computer.disconnected" ? null : computerId,
      type: notice.type,
      body: notice,
    });
    if (added) this.#deliver(notice.userId);
    return added;
  }

  #deliver(userId: string): void {
    if (this.#closing.signal.aborted || this.#queues.has(userId)) return;
    const queue = this.#empty(userId).catch((error: unknown) => {
      this.#queues.delete(userId);
      this.#options.onError(error);
    });
    this.#queues.set(userId, queue);
  }

  async #empty(userId: string): Promise<void> {
    const { database, onError } = this.#options;
    // Lets `#deliver` record the queue before it can end.
    await Promise.resolve();
    let retryMs = FIRST_RETRY_MS;
    while (!this.#closing.signal.aborted) {
      const next = database.nextNotice(userId);
      if (next === undefined) {
        this.#queues.delete(userId);
        return;
      }
      const notice = next.body as Notice;
      const tooOld = Date.now() - next.createdAt > GIVE_UP_MS;
      if (tooOld) onError(new Error(`The agent did not take a ${notice.type} notice for 3 days.`));
      if (tooOld || this.#isSettled(notice)) {
        database.settleNotice(next.seq);
        continue;
      }
      try {
        await this.#send(next.id, notice);
        database.settleNotice(next.seq);
        retryMs = FIRST_RETRY_MS;
      } catch (error) {
        if (this.#closing.signal.aborted) return;
        onError(error);
        const { signal } = this.#closing;
        await NodeTimersPromises.setTimeout(retryMs, undefined, { signal }).catch(() => undefined);
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
      }
    }
  }

  /** The user can answer or approve in T3 Code while the agent still waits for the notice. */
  #isSettled(notice: Notice): boolean {
    if (notice.type !== "task.waiting") return false;
    const task = this.#options.database.task(notice.userId, notice.task.id)?.task;
    return !task?.waitingOn.some(({ key }) => key === notice.waitingOn.key);
  }

  async #send(id: string, notice: Notice): Promise<void> {
    const body = JSON.stringify(notice);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await fetch(this.#options.callbackUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": signNotice(this.#options.callbackSecret, id, timestamp, body),
      },
      body,
      redirect: "error",
      signal: AbortSignal.any([this.#closing.signal, AbortSignal.timeout(ANSWER_TIMEOUT_MS)]),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`The agent answered a notice with ${response.status}.`);
  }
}
