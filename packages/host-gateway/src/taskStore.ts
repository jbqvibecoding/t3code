import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { JsonSchema, ModelChoice, Question, RuntimeMode } from "./hostConnection.ts";
import type { CredentialStore, HostCredentials } from "./hostOAuth.ts";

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
      readonly kind: "answer";
      /** The `requestId` that `TaskTracker.answer` takes. */
      readonly key: string;
      readonly questions: ReadonlyArray<Question>;
    };

export interface Task {
  readonly id: string;
  readonly host: string;
  readonly title: string;
  readonly runtimeMode: RuntimeMode;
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

export interface TaskStore {
  /** Finished ones too: they tell a lost launch from an older task with the same wording. */
  readonly listTasks: (host: string) => Promise<ReadonlyArray<Task>>;
  readonly saveTask: (task: Task) => Promise<void>;
}

interface StoredState {
  readonly credentials: Readonly<Record<string, HostCredentials>>;
  readonly tasks: Readonly<Record<string, Task>>;
}

/** Keeps everything in one JSON file only its owner can read. For one process on one machine. */
export class FileStore implements CredentialStore, TaskStore {
  readonly #path: string;
  #state: Promise<StoredState> | undefined;
  #writing: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  async loadCredentials(host: string): Promise<HostCredentials | undefined> {
    return (await this.#load()).credentials[host];
  }

  saveCredentials(host: string, credentials: HostCredentials): Promise<void> {
    return this.#update((state) => ({
      ...state,
      credentials: { ...state.credentials, [host]: credentials },
    }));
  }

  async listTasks(host: string): Promise<ReadonlyArray<Task>> {
    return Object.values((await this.#load()).tasks).filter((task) => task.host === host);
  }

  saveTask(task: Task): Promise<void> {
    return this.#update((state) => ({ ...state, tasks: { ...state.tasks, [task.id]: task } }));
  }

  #load(): Promise<StoredState> {
    this.#state ??= NodeFSP.readFile(this.#path, "utf8").then(
      (text) => JSON.parse(text) as StoredState,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return { credentials: {}, tasks: {} };
        throw error;
      },
    );
    return this.#state;
  }

  #update(change: (state: StoredState) => StoredState): Promise<void> {
    const write = this.#writing.then(async () => {
      const state = change(await this.#load());
      await NodeFSP.mkdir(NodePath.dirname(this.#path), { recursive: true, mode: 0o700 });
      // Renamed into place, so a crash leaves the old file or the new one, never half of one.
      const next = `${this.#path}.next`;
      await NodeFSP.writeFile(next, JSON.stringify(state, null, 2), { mode: 0o600 });
      await NodeFSP.rename(next, this.#path);
      this.#state = Promise.resolve(state);
    });
    // A failed write is its caller's to handle; the next one starts from the last good state.
    this.#writing = write.catch(() => undefined);
    return write;
  }
}
