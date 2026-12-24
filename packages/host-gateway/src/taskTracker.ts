import * as NodeCrypto from "node:crypto";

import {
  type Answers,
  type FollowedRun,
  type HostConnection,
  HostRefusedError,
  HostUnreachableError,
  type JsonSchema,
  type ModelChoice,
  type RunOutcome,
  SignInRequiredError,
  type ThreadItem,
} from "./hostConnection.ts";
import type { Task, TaskStatus, TaskStore, WaitingOn } from "./taskStore.ts";

/** Whether the gateway can see the Host now. `lost` leaves every task as it was last seen. */
export type HostContact = "connected" | "lost" | "sign_in_required";

export type TaskNotice =
  | { readonly kind: "waiting"; readonly task: Task; readonly waitingOn: WaitingOn }
  | { readonly kind: "finished"; readonly task: Task };

export interface NewTask {
  /** Starting one that exists returns it, so a caller that got no answer can ask again. */
  readonly id?: string;
  readonly title: string;
  readonly message: string;
  readonly projectId?: string;
  readonly model?: ModelChoice;
  readonly outputSchema?: JsonSchema;
}

/** The task cannot take this now, whatever the Host says. */
export class TaskStateError extends Error {
  override readonly name = "TaskStateError";
}

export interface TaskTrackerOptions {
  readonly connection: HostConnection;
  readonly tasks: TaskStore;
  /**
   * Hands the user a notice, without waiting for their answer. Repeated when it rejects, or when
   * the gateway dies before that is recorded.
   */
  readonly notify: (notice: TaskNotice) => Promise<void>;
  readonly onContact?: (contact: HostContact) => void;
  /** Failures that neither the user nor a retry settles, such as a Host of an unknown version. */
  readonly onError?: (error: unknown) => void;
}

/** Finds what a missed event would have told. */
const SWEEP_MS = 5 * 60_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

const ENDED: Readonly<Record<string, TaskStatus>> = {
  completed: "completed",
  failed: "failed",
  interrupted: "stopped",
  cancelled: "stopped",
  rolled_back: "stopped",
};

/** Codes for a thread or run that the user deleted in T3 Code. */
const GONE = new Set(["thread_not_found", "run_not_found"]);

/** What a Host also answers while it starts, until it has checked its agents. */
const NOT_READY = new Set(["provider_unavailable", "model_unavailable"]);
/** With the doubling wait between them, about a minute. */
const MAX_REFUSALS = 7;

const isFinished = (task: Task): boolean =>
  task.status === "completed" || task.status === "failed" || task.status === "stopped";

const finishedKey = (task: Task) => `finished:${task.requestId}`;

/** A Host's own ids run to hundreds of characters, which a language model would copy wrongly. */
const requestKey = (hostId: string) =>
  NodeCrypto.createHash("sha256").update(hostId).digest("base64url").slice(0, 12);

/** It ended and its user knows, so nothing is left to follow. */
export const isSettled = (task: Task): boolean =>
  isFinished(task) && task.noticed.includes(finishedKey(task));

/**
 * Follows the tasks one Host works on. An event only says that something changed: the state always
 * comes from reading the Host, so a lost, repeated or late event cannot leave a task wrong.
 */
export class TaskTracker {
  readonly #options: TaskTrackerOptions;
  readonly #turns = new Map<string, Promise<unknown>>();
  #contact: HostContact = "lost";
  #following = false;
  #closed = true;
  #retryMs = FIRST_RETRY_MS;
  #timer: NodeJS.Timeout | undefined;
  #sweepDueAt = Number.POSITIVE_INFINITY;
  #lastSweep: Promise<void> = Promise.resolve();
  #nextSweep: Promise<void> | undefined;

  constructor(options: TaskTrackerOptions) {
    this.#options = options;
  }

  get contact(): HostContact {
    return this.#contact;
  }

  /**
   * Connects and brings every unfinished task up to date. Keeps trying an unreachable Host. After
   * `sign_in_required` it waits: open it again once the user signed in.
   */
  async open(): Promise<void> {
    this.#closed = false;
    this.#following = false;
    this.#setContact("lost");
    await this.#sweepSoon();
  }

  /** The Host's agents work on; opening a tracker on the same store picks their tasks up again. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#unschedule();
    await this.#options.connection.close();
    await Promise.allSettled([this.#lastSweep, ...this.#turns.values()]);
  }

  /** Records a task and sends it. While the Host is away it stays `launching` and is sent later. */
  async start(task: NewTask): Promise<Task> {
    const { tasks } = this.#options;
    const id = task.id ?? NodeCrypto.randomUUID();
    await this.#inTurn(id, async () => {
      if ((await tasks.loadTask(id)) !== undefined) return;
      await tasks.saveTask({
        id,
        // Both as the Host will store them, which is how a lost launch is recognised.
        title: task.title.trim().replaceAll(/\s+/g, " "),
        message: task.message.trim(),
        projectId: task.projectId,
        model: task.model,
        outputSchema: task.outputSchema,
        status: "launching",
        stopRequested: false,
        requestId: id,
        sentUnder: undefined,
        refusals: 0,
        threadId: undefined,
        link: undefined,
        runId: undefined,
        waitingOn: [],
        reply: undefined,
        output: undefined,
        problem: undefined,
        noticed: [],
      });
    });
    return this.#refresh(id);
  }

  /** Says more on a task's thread, and follows the turn that answers. A repeated `id` counts once. */
  async followUp(taskId: string, message: string, id?: string): Promise<Task> {
    await this.#inTurn(taskId, async () => {
      const task = await this.#task(taskId);
      if (id !== undefined && task.requestId === id) return;
      if (task.threadId === undefined) {
        throw new TaskStateError("The task never started on the Host.");
      }
      if (task.status !== "running" && !isFinished(task)) {
        throw new TaskStateError(`The task takes no message while it is ${task.status}.`);
      }
      await this.#options.tasks.saveTask({
        ...task,
        status: "launching",
        stopRequested: false,
        message: message.trim(),
        requestId: id ?? NodeCrypto.randomUUID(),
        sentUnder: undefined,
        refusals: 0,
        waitingOn: [],
        reply: undefined,
        output: undefined,
        problem: undefined,
      });
    });
    return this.#refresh(taskId);
  }

  /** Answers the question that goes by `key`. Rejects when the answer did not reach the Host. */
  async answer(taskId: string, key: string, answers: Answers): Promise<Task> {
    if (this.#contact === "sign_in_required") {
      throw new SignInRequiredError("The Host needs a new sign-in.");
    }
    const { threadId } = await this.#task(taskId);
    if (threadId === undefined) {
      throw new TaskStateError("The task has not started on the Host.");
    }
    const { connection } = this.#options;
    const { questionIds } = await connection.pendingRequests(threadId);
    const requestId = questionIds.find((id) => requestKey(id) === key);
    if (requestId === undefined) {
      throw new TaskStateError("This question is no longer open.");
    }
    await connection.answerQuestion(threadId, requestId, answers);
    return this.#refresh(taskId);
  }

  /** Stops a task, as soon as the Host can be reached. The returned status says whether it has. */
  async stop(taskId: string): Promise<Task> {
    await this.#inTurn(taskId, async () => {
      await this.#options.tasks.saveTask({ ...(await this.#task(taskId)), stopRequested: true });
    });
    return this.#refresh(taskId);
  }

  async #refresh(taskId: string): Promise<Task> {
    await this.#reconcile(taskId).catch((error: unknown) => this.#failed(error));
    const task = await this.#task(taskId);
    if (this.#following && task.status === "launching") this.#retrySoon();
    return task;
  }

  /** Brings one task in line with the Host, and tells the user what is new. */
  #reconcile(taskId: string): Promise<void> {
    return this.#inTurn(taskId, async () => {
      let task = await this.#task(taskId);
      try {
        if (task.stopRequested && task.status === "launching" && task.sentUnder === undefined) {
          task = await this.#save({ ...task, status: "stopped" });
        }
        // As last seen. The sweep that connects again reads it.
        if (!this.#following && !isFinished(task)) return;
        if (task.status === "launching") task = await this.#deliver(task);
        if (!isFinished(task)) task = await this.#read(task);
      } catch (error) {
        if (!(error instanceof HostRefusedError)) throw error;
        if (task.status === "launching" && NOT_READY.has(error.code)) {
          task = await this.#save({ ...task, refusals: task.refusals + 1 });
          if (task.refusals < MAX_REFUSALS) return;
        }
        // While launching, a refusal is the answer: the Host will not run this message.
        if (task.status !== "launching" && !GONE.has(error.code)) throw error;
        task = await this.#save({
          ...task,
          status: task.status === "launching" ? "failed" : "stopped",
          waitingOn: [],
          problem: error.message,
        });
      }
      await this.#tell(task);
    });
  }

  async #deliver(task: Task): Promise<Task> {
    const { connection } = this.#options;
    const { sentUnder, threadId } = task;
    const signIn = await connection.signInId();
    // Sent before, but under a sign-in this one does not share request ids with: look for it.
    const arrived =
      sentUnder !== undefined && (sentUnder !== signIn || task.stopRequested)
        ? await this.#findDelivered(task)
        : undefined;
    if (arrived === undefined && task.stopRequested) {
      return this.#save({ ...task, status: "stopped" });
    }
    if (arrived !== undefined) return this.#save({ ...task, ...arrived, status: "running" });
    // Saved first: after a crash the same request id finds the same thread instead of a second one.
    const sending = await this.#save({ ...task, sentUnder: signIn });
    const { title, message, projectId, model, outputSchema } = task;
    const clientRequestId = task.requestId;
    const run =
      threadId === undefined
        ? await connection.launch({
            title,
            message,
            projectId,
            model,
            outputSchema,
            clientRequestId,
          })
        : await connection.send({ threadId, message, outputSchema, clientRequestId });
    return this.#save({ ...sending, ...run, link: run.link ?? task.link, status: "running" });
  }

  async #findDelivered(task: Task): Promise<FollowedRun | undefined> {
    const { connection, tasks } = this.#options;
    if (task.threadId !== undefined) {
      const last = await connection.userMessage(task.threadId, "last");
      // The same words may have been the previous message, which `runId` still names.
      return last?.text === task.message && last.runId !== task.runId
        ? { threadId: task.threadId, link: task.link, runId: last.runId }
        : undefined;
    }
    const known = new Set((await tasks.listTasks()).map((other) => other.threadId));
    for (const { threadId, title, link } of await connection.findThreads(task.title)) {
      if (title !== task.title || known.has(threadId)) continue;
      const first = await connection.userMessage(threadId, "first");
      if (first?.text === task.message) return { threadId, link, runId: first.runId };
    }
    return undefined;
  }

  async #read(task: Task): Promise<Task> {
    const { connection } = this.#options;
    const { threadId } = task;
    if (threadId === undefined) return task;
    if (task.stopRequested) await connection.stop(threadId);
    const outcome = await connection.outcome(threadId, task.runId);
    const ended = outcome.settled ? ENDED[outcome.status] : undefined;
    const waitingOn = task.stopRequested ? [] : await this.#waitingOn(task, threadId);
    if (ended !== undefined && !waitingOn.some((waiting) => waiting.kind === "answer")) {
      return this.#finish(task, threadId, ended, outcome);
    }
    return this.#save({
      ...task,
      // A question outlives its turn when the Host restarts. The answer then starts a new turn,
      // so the thread's latest one is followed from here.
      ...(ended === undefined ? {} : { runId: undefined }),
      status: waitingOn.some((waiting) => waiting.kind !== "answer")
        ? "waiting_approval"
        : waitingOn.length > 0
          ? "waiting_answer"
          : "running",
      waitingOn,
    });
  }

  async #waitingOn(task: Task, threadId: string): Promise<ReadonlyArray<WaitingOn>> {
    const { connection } = this.#options;
    const { questionIds, approvals, secrets } = await connection.pendingRequests(threadId);
    const only = (kind: "approval" | "secret") => (item: ThreadItem) => ({
      kind,
      key: requestKey(item.itemId),
      request: item.text,
    });
    const waitingOn: Array<WaitingOn> = [
      ...approvals.map(only("approval")),
      ...secrets.map(only("secret")),
    ];
    for (const requestId of questionIds) {
      const key = requestKey(requestId);
      waitingOn.push(
        task.waitingOn.find((waiting) => waiting.key === key) ?? {
          kind: "answer",
          key,
          questions: await connection.readQuestion(threadId, requestId),
        },
      );
    }
    return waitingOn;
  }

  async #finish(
    task: Task,
    threadId: string,
    status: TaskStatus,
    { runId, output }: RunOutcome,
  ): Promise<Task> {
    const { connection } = this.#options;
    const reply = await connection.reply(threadId, runId);
    const lacksOutput = task.outputSchema !== undefined && output === undefined;
    const problem =
      status === "completed"
        ? lacksOutput
          ? "The agent finished without returning the data it was asked for."
          : undefined
        : task.stopRequested
          ? undefined
          : await connection.endReason(threadId, runId);
    return this.#save({ ...task, status, runId, waitingOn: [], reply, output, problem });
  }

  async #tell(task: Task): Promise<void> {
    const notices: Array<[key: string, notice: TaskNotice]> = task.waitingOn.map((waitingOn) => [
      waitingOn.key,
      { kind: "waiting", task, waitingOn },
    ]);
    if (isFinished(task)) notices.push([finishedKey(task), { kind: "finished", task }]);
    let current = task;
    for (const [key, notice] of notices) {
      if (current.noticed.includes(key)) continue;
      await this.#options.notify(notice);
      // Recorded after the user has it: a crash in between repeats a notice, never loses one.
      current = await this.#save({ ...current, noticed: [...current.noticed, key] });
    }
  }

  /** One that has not begun yet covers this request too. */
  #sweepSoon(): Promise<void> {
    const begin = () => {
      this.#nextSweep = undefined;
      return this.#sweep();
    };
    this.#nextSweep ??= this.#lastSweep.then(begin, begin);
    this.#lastSweep = this.#nextSweep;
    return this.#lastSweep;
  }

  async #sweep(): Promise<void> {
    if (this.#closed) return;
    this.#unschedule();
    const { connection, tasks } = this.#options;
    try {
      if (!this.#following) {
        await connection.open({
          onThread: (threadId) => void this.#changed(threadId),
          onGap: () => void this.#sweepSoon(),
          onLost: () => this.#lost(),
        });
        this.#following = true;
        this.#setContact("connected");
      }
      for (const task of await tasks.openTasks()) {
        try {
          await this.#reconcile(task.id);
        } catch (error) {
          if (error instanceof HostUnreachableError || error instanceof SignInRequiredError) {
            throw error;
          }
          // One task's trouble must not keep the others from being read.
          this.#options.onError?.(error);
        }
      }
      const undelivered = (await tasks.openTasks()).some((task) => task.status === "launching");
      if (undelivered) this.#retrySoon();
      else {
        this.#retryMs = FIRST_RETRY_MS;
        this.#sweepIn(SWEEP_MS);
      }
    } catch (error) {
      this.#failed(error);
    }
  }

  async #changed(threadId: string): Promise<void> {
    try {
      const open = await this.#options.tasks.openTasks();
      const task = open.find((candidate) => candidate.threadId === threadId);
      if (task !== undefined) await this.#reconcile(task.id);
    } catch (error) {
      this.#failed(error);
    }
  }

  #failed(error: unknown): void {
    if (this.#closed) return;
    if (error instanceof SignInRequiredError) {
      this.#following = false;
      this.#unschedule();
      this.#setContact("sign_in_required");
    } else if (error instanceof HostUnreachableError) {
      this.#lost();
    } else {
      this.#options.onError?.(error);
      this.#sweepIn(SWEEP_MS);
    }
  }

  #lost(): void {
    if (this.#closed) return;
    this.#following = false;
    this.#setContact("lost");
    this.#retrySoon();
  }

  /** Calls that fail together find the first one's retry in place, so the wait doubles once. */
  #retrySoon(): void {
    if (this.#sweepIn(this.#retryMs)) this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
  }

  /** Returns false when a sweep is already due by then, and leaves that one. */
  #sweepIn(delayMs: number): boolean {
    const dueAt = performance.now() + delayMs;
    if (this.#closed || this.#sweepDueAt <= dueAt) return false;
    clearTimeout(this.#timer);
    this.#sweepDueAt = dueAt;
    this.#timer = setTimeout(() => void this.#sweepSoon(), delayMs);
    return true;
  }

  #unschedule(): void {
    clearTimeout(this.#timer);
    this.#sweepDueAt = Number.POSITIVE_INFINITY;
  }

  #setContact(contact: HostContact): void {
    if (contact === this.#contact) return;
    this.#contact = contact;
    this.#options.onContact?.(contact);
  }

  /** One at a time per task, so two events cannot both find the same notice untold. */
  #inTurn<Result>(taskId: string, work: () => Promise<Result>): Promise<Result> {
    const turn = (this.#turns.get(taskId) ?? Promise.resolve()).then(work, work);
    this.#turns.set(taskId, turn);
    const forget = () => {
      if (this.#turns.get(taskId) === turn) this.#turns.delete(taskId);
    };
    void turn.then(forget, forget);
    return turn;
  }

  async #task(taskId: string): Promise<Task> {
    const task = await this.#options.tasks.loadTask(taskId);
    if (task === undefined) throw new Error(`There is no task ${taskId} on this Host.`);
    return task;
  }

  async #save(task: Task): Promise<Task> {
    await this.#options.tasks.saveTask(task);
    return task;
  }
}
