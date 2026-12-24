import type { JsonSchema, ModelChoice, Question } from "./hostConnection.ts";

export type TaskStatus =
  /** The Host has not confirmed the message yet. It is sent again until it does. */
  | "launching"
  | "running"
  | "waiting_approval"
  | "waiting_answer"
  | "completed"
  | "failed"
  | "stopped";

export type WaitingOn =
  | {
      readonly kind: "approval";
      readonly key: string;
      /** What the agent asks to do, such as the command it wants to run. */
      readonly request: string;
    }
  | {
      /** A password or key. It never comes this way: only the user can give it, on `Task.link`. */
      readonly kind: "secret";
      readonly key: string;
      readonly request: string;
    }
  | {
      readonly kind: "answer";
      /** What `TaskTracker.answer` takes. */
      readonly key: string;
      readonly questions: ReadonlyArray<Question>;
    };

export interface Task {
  readonly id: string;
  readonly title: string;
  readonly projectId: string | undefined;
  readonly model: ModelChoice | undefined;
  readonly outputSchema: JsonSchema | undefined;
  readonly status: TaskStatus;
  /** The user asked to stop it, which holds even while the Host cannot be reached. */
  readonly stopRequested: boolean;

  /** The latest message. The first one launches the thread. */
  readonly message: string;
  /** The message's `clientRequestId`: sent twice, it still counts once. */
  readonly requestId: string;
  /** The sign-in it was last sent under. A Host remembers a `requestId` only within one. */
  readonly sentUnder: string | undefined;
  /** How often the Host turned it down for a reason that may pass. */
  readonly refusals: number;

  readonly threadId: string | undefined;
  /** Opens the thread in T3 Code, where the user approves what it asks. */
  readonly link: string | undefined;
  readonly runId: string | undefined;

  readonly waitingOn: ReadonlyArray<WaitingOn>;
  readonly reply: string | undefined;
  readonly output: unknown;
  /** Why it did not complete, or what a completed task still lacks. */
  readonly problem: string | undefined;
  /** Notices the user already got. */
  readonly noticed: ReadonlyArray<string>;
}

/** One Host's. */
export interface TaskStore {
  readonly loadTask: (id: string) => Promise<Task | undefined>;
  /** The ones not settled yet. */
  readonly openTasks: () => Promise<ReadonlyArray<Task>>;
  /** Settled ones too: they tell a lost launch from an older task with the same wording. */
  readonly listTasks: () => Promise<ReadonlyArray<Task>>;
  readonly saveTask: (task: Task) => Promise<void>;
}
