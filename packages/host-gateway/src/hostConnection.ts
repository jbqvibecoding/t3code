import {
  Client,
  type FetchLike,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";

import { hostFetch } from "./hostFetch.ts";
import { type CredentialStore, savedToken } from "./hostOAuth.ts";
import { ToolResult, UnexpectedResultError } from "./toolResult.ts";

export interface ModelChoice {
  /** A provider set up on the Host, such as `claudeAgent`. */
  readonly instanceId: string;
  readonly model: string;
}

/** One of the user's agents on the Host, such as their own Claude Code. */
export interface HostAgent {
  readonly instanceId: string;
  readonly name: string;
  /** The ids a `ModelChoice` takes. */
  readonly models: ReadonlyArray<string>;
  /** Why it cannot take work now, such as a missing sign-in. Empty when it can. */
  readonly problems: ReadonlyArray<string>;
}

export type JsonSchema = Readonly<Record<string, unknown>>;

export interface LaunchRequest {
  readonly title: string;
  readonly message: string;
  /** Without one the thread gets a new empty folder. */
  readonly projectId: string | undefined;
  readonly model: ModelChoice | undefined;
  /** What the agent must hand back as data, besides its reply. */
  readonly outputSchema: JsonSchema | undefined;
  readonly clientRequestId: string;
}

export interface FollowedRun {
  readonly threadId: string;
  /** Opens the thread in T3 Code. */
  readonly link: string | undefined;
  readonly runId: string | undefined;
}

export interface RunOutcome {
  /** False while the run works or waits, or background work it started is left. */
  readonly settled: boolean;
  readonly status: string;
  /** Once settled, the run that holds the final answer. */
  readonly runId: string | undefined;
  readonly output: unknown;
}

export interface ThreadItem {
  readonly itemId: string;
  readonly type: string;
  readonly status: string;
  readonly runId: string | undefined;
  readonly text: string;
}

export interface PendingRequests {
  /** Answer each with `answerQuestion`. */
  readonly questionIds: ReadonlyArray<string>;
  /** Only a person can settle these, in T3 Code or on a phone paired with it. */
  readonly approvals: ReadonlyArray<ThreadItem>;
  /** As `approvals`. The Host leaves them out when it counts what is pending. */
  readonly secrets: ReadonlyArray<ThreadItem>;
}

export interface Question {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiSelect: boolean;
}

/** By question `id`: the chosen labels, or the user's own words. */
export type Answers = Readonly<Record<string, string | ReadonlyArray<string>>>;

/** The Host could not be reached. Says nothing about whether its agents still work. */
export class HostUnreachableError extends Error {
  override readonly name = "HostUnreachableError";
}

/** The Host no longer accepts the saved sign-in: it expired, was revoked, or never existed. */
export class SignInRequiredError extends Error {
  override readonly name = "SignInRequiredError";
}

/** The Host understood the call and turned it down. */
export class HostRefusedError extends Error {
  override readonly name = "HostRefusedError";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface HostEvents {
  /** A thread on the Host settled, or began or stopped waiting on a person. */
  readonly onThread: (threadId: string) => void;
  /** Events may have been missed. */
  readonly onGap: () => void;
  /** No more events come until the connection is opened again, which also tells why they ended. */
  readonly onLost: () => void;
}

export interface HostConnectionOptions {
  /** The Host's MCP URL, as T3 Code's **MCP URL** copies it. */
  readonly host: string;
  readonly credentials: CredentialStore;
  readonly clientName: string;
  readonly fetch?: FetchLike;
}

const EVENTS = ["thread.run_settled", "thread.needs_input", "thread.input_resolved"];
/** A computer that just went to sleep answers nothing. */
const CALL_TIMEOUT_MS = 20_000;
/** Before it lists its agents, the Host checks each that is not signed in, for up to 25 seconds. */
const AGENTS_TIMEOUT_MS = 40_000;
const TEXT_PAGE_CHARS = 20_000;
const MAX_TEXT_PAGES = 20;
const MAX_ACTIVITY_PAGES = 5;

/** Client errors that a tunnel or a busy Host answers with, and that pass by themselves. */
const PASSING_STATUSES = new Set([404, 408, 429]);

const hostError = (error: unknown): Error => {
  if (error instanceof HostRefusedError || error instanceof UnexpectedResultError) return error;
  if (error instanceof UnauthorizedError) {
    return new SignInRequiredError("The Host needs a new sign-in.", { cause: error });
  }
  if (error instanceof ProtocolError) {
    return new HostRefusedError(String(error.code), error.message);
  }
  if (
    error instanceof SdkHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    !PASSING_STATUSES.has(error.status)
  ) {
    return new HostRefusedError(String(error.status), error.message);
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.CapabilityNotSupported) {
    return new HostRefusedError("unsupported", "This Host does not offer MCP events. Update it.");
  }
  return new HostUnreachableError(error instanceof Error ? error.message : String(error), {
    cause: error,
  });
};

const refusal = (tool: string, content: unknown): HostRefusedError => {
  const blocks = Array.isArray(content) ? (content as ReadonlyArray<{ text?: unknown }>) : [];
  const text = blocks.map((block) => (typeof block.text === "string" ? block.text : "")).join("\n");
  try {
    const failure = new ToolResult(tool, JSON.parse(text));
    return new HostRefusedError(failure.string("code"), failure.string("message"));
  } catch {
    return new HostRefusedError("unknown", text || `${tool} failed without a reason.`);
  }
};

const threadItem = (item: ToolResult): ThreadItem => ({
  itemId: item.string("itemId"),
  type: item.string("type"),
  status: item.string("status"),
  runId: item.optionalString("runId"),
  text: item.optionalString("text") ?? "",
});

/** Says so when the text was cut, or a person would take the start of a command for all of it. */
const excerpt = (item: ToolResult): ThreadItem => {
  const whole = threadItem(item);
  return item.flag("textTruncated")
    ? { ...whole, text: `${whole.text}… (cut here; T3 Code shows all of it)` }
    : whole;
};

/**
 * One signed-in Host: the T3 tools the gateway uses, and the Host's events. There is no method to
 * approve a permission request because a Host takes that only from a person on a paired device.
 */
export class HostConnection {
  readonly #options: HostConnectionOptions;
  #client: Client | undefined;
  #transport: StreamableHTTPClientTransport | undefined;
  #events: HostEvents | undefined;

  constructor(options: HostConnectionOptions) {
    this.#options = options;
  }

  get host(): string {
    return this.#options.host;
  }

  /** Changes with every sign-in; undefined before the first. */
  async signInId(): Promise<string | undefined> {
    return (await this.#options.credentials.loadCredentials())?.signIn?.id;
  }

  /** Connects and follows the Host's events. Opening again drops the previous connection. */
  async open(events: HostEvents): Promise<void> {
    await this.close();
    const { host, credentials, clientName, fetch } = this.#options;
    const extension = new EventsClientExtension({});
    const client = new Client(
      { name: clientName, version: "0.1.0" },
      { versionNegotiation: { mode: "auto" }, extensions: [extension], logger: {} },
    );
    const transport = new StreamableHTTPClientTransport(new URL(host), {
      authProvider: savedToken(credentials),
      fetch: hostFetch(host, fetch),
    });
    this.#client = client;
    this.#transport = transport;
    this.#events = events;
    // The library reports a broken event stream only here, and goes on to retry it by itself.
    client.onerror = (error) => void this.#failure(client, error);
    try {
      await client.connect(transport, { timeout: CALL_TIMEOUT_MS });
      const subscriptions = await Promise.all(
        EVENTS.map((name) => extension.subscribe({ name, onGap: () => events.onGap() })),
      );
      for (const subscription of subscriptions) {
        const followed = (async () => {
          for await (const event of subscription) {
            if (typeof event.data.threadId === "string") events.onThread(event.data.threadId);
          }
        })();
        const ended = () => this.#lost(client);
        void followed.then(ended, ended);
      }
    } catch (error) {
      await this.close();
      throw hostError(error);
    }
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    await client?.close();
    // Until the Host has answered once, the client does not close it.
    await this.#transport?.close();
  }

  /** Whoever made the call that failed, the connection is lost for all. */
  #failure(client: Client, error: unknown): Error {
    const failure = hostError(error);
    if (failure instanceof HostUnreachableError) this.#lost(client);
    return failure;
  }

  #lost(client: Client): void {
    // Closing from this side also ends what follows the events, and is not a loss.
    if (this.#client === client) this.#events?.onLost();
  }

  /** What its user called this machine in T3 Code. */
  async hostName(): Promise<string> {
    return (await this.#call("t3_environment_read", {})).string("label");
  }

  async agents(): Promise<ReadonlyArray<HostAgent>> {
    const result = await this.#call("orchestrator_capabilities", {}, AGENTS_TIMEOUT_MS);
    return result.objects("providers").map((provider) => ({
      instanceId: provider.string("providerInstanceId"),
      name: provider.optionalString("displayName") ?? provider.string("driverKind"),
      models: provider.objects("models").map((model) => model.string("id")),
      problems: provider.strings("constraints"),
    }));
  }

  async launch(request: LaunchRequest): Promise<FollowedRun> {
    try {
      return await this.#launch(request);
    } catch (error) {
      // Without a model the Host takes its default, which nobody has set on a new computer.
      const mayLackModel = error instanceof HostRefusedError && error.code === "invalid_request";
      if (request.model !== undefined || !mayLackModel) throw error;
      return this.#launch({ ...request, model: await this.#firstModel() });
    }
  }

  /** What T3 Code itself starts with until its user picks something else. */
  async #firstModel(): Promise<ModelChoice> {
    for (const { instanceId, models, problems } of await this.agents()) {
      const [model] = models;
      if (problems.length === 0 && model !== undefined) return { instanceId, model };
    }
    throw new HostRefusedError(
      "provider_unavailable",
      "No agent on this computer can take work yet. Its user has to set one up there, such as Claude Code, and sign in to it.",
    );
  }

  async #launch({ projectId, model, ...request }: LaunchRequest): Promise<FollowedRun> {
    const result = await this.#call("t3_thread_launch", {
      ...request,
      // The agent asks its user before it runs a command or changes a file.
      runtimeMode: "approval-required",
      ...(projectId === undefined ? { scratch: true } : { projectId }),
      modelSelection: model,
    });
    return {
      threadId: result.string("threadId"),
      link: result.optionalString("link"),
      runId: result.optionalString("runId"),
    };
  }

  /** Says more on a thread. A message to an agent at work reaches it in the turn it is on. */
  async send(request: {
    readonly threadId: string;
    readonly message: string;
    readonly outputSchema: JsonSchema | undefined;
    readonly clientRequestId: string;
  }): Promise<FollowedRun> {
    const result = await this.#call("t3_thread_send", request);
    return {
      threadId: request.threadId,
      link: result.optionalString("link"),
      runId: result.string("runId"),
    };
  }

  /** Stops the thread as its Stop button does, with everything it delegated. */
  async stop(threadId: string): Promise<void> {
    await this.#call("t3_thread_interrupt", { threadId, stop: true });
  }

  /** Threads whose title contains `title`, newest first. */
  async findThreads(
    title: string,
  ): Promise<
    ReadonlyArray<{ readonly threadId: string; title: string; link: string | undefined }>
  > {
    const result = await this.#call("t3_thread_list", {
      allProjects: true,
      titleContains: title.slice(0, 256),
      limit: 100,
    });
    return result.objects("threads").map((thread) => ({
      threadId: thread.string("threadId"),
      title: thread.string("title"),
      link: thread.optionalString("link"),
    }));
  }

  /** The first or the latest message someone sent on a thread. */
  async userMessage(threadId: string, which: "first" | "last"): Promise<ThreadItem | undefined> {
    const result = await this.#call("t3_thread_read", {
      threadId,
      view: "messages",
      limit: 20,
      maxCharsPerItem: TEXT_PAGE_CHARS,
      ...(which === "first" ? { afterPosition: -1 } : {}),
    });
    const sent = result.objects("items").filter((item) => item.string("type") === "user_message");
    const message = which === "first" ? sent[0] : sent.at(-1);
    return message === undefined ? undefined : this.#inFull(threadId, message);
  }

  /**
   * Where a run stands now, or the thread's latest one without `runId`. Follows a run that the
   * Host carried on as a new one after a restart.
   */
  async outcome(threadId: string, runId: string | undefined): Promise<RunOutcome> {
    const result = await this.#call("t3_thread_wait", {
      threadId,
      runId,
      untilDelegatedWorkSettled: true,
      timeoutMs: 1,
    });
    const answer = result.value("resultRun") === undefined ? result : result.object("resultRun");
    return {
      settled: !result.flag("timedOut"),
      status: answer.string("status"),
      runId: answer.optionalString("runId"),
      output: result.value("output"),
    };
  }

  /** What a thread waits on a person for. A question can outlive the turn that asked it. */
  async pendingRequests(threadId: string): Promise<PendingRequests> {
    let page = await this.#activity(threadId);
    const count = page.object("thread").number("pendingRequestCount");
    const questionIds =
      count === 0
        ? []
        : (await this.#call("t3_pending_request", { action: "list", threadId })).strings(
            "requestIds",
          );
    const approvals: Array<ThreadItem> = [];
    const secrets: Array<ThreadItem> = [];
    for (let pages = 1; ; pages++) {
      for (const item of page.objects("items").map(excerpt)) {
        if (item.status !== "waiting" || !item.type.endsWith("_request")) continue;
        if (item.type === "secret_request") secrets.push(item);
        else if (item.type !== "user_input_request") approvals.push(item);
      }
      // Sub-agents can write many items after the one that waits.
      const earlier = page.value("earlierPosition");
      const allFound = approvals.length + questionIds.length >= count;
      if (allFound || typeof earlier !== "number" || pages === MAX_ACTIVITY_PAGES) break;
      page = await this.#activity(threadId, earlier);
    }
    return { questionIds, approvals, secrets };
  }

  /** The last thing the agent said in a run, in full. */
  async reply(threadId: string, runId: string | undefined): Promise<string | undefined> {
    const result = await this.#call("t3_thread_read", {
      threadId,
      view: "messages",
      limit: 20,
      maxCharsPerItem: TEXT_PAGE_CHARS,
    });
    const last = result
      .objects("items")
      .findLast(
        (item) =>
          item.string("type") === "assistant_message" &&
          (runId === undefined || item.optionalString("runId") === runId),
      );
    return last === undefined ? undefined : (await this.#inFull(threadId, last)).text;
  }

  /** Why a run ended without finishing its work, in the Host's words. */
  async endReason(threadId: string, runId: string | undefined): Promise<string | undefined> {
    const items = (await this.#activity(threadId))
      .objects("items")
      .map(excerpt)
      .filter((item) => runId === undefined || item.runId === runId);
    // A Host restart leaves only a notice, and a notice can also be about something else.
    for (const type of ["error", "run_interrupt_result", "system_notice"]) {
      const last = items.findLast((item) => item.type === type);
      if (last !== undefined) return last.text;
    }
    return undefined;
  }

  async readQuestion(threadId: string, requestId: string): Promise<ReadonlyArray<Question>> {
    const result = await this.#call("t3_pending_request", { action: "read", threadId, requestId });
    return result.objects("questions").map((question) => ({
      id: question.string("id"),
      header: question.string("header"),
      question: question.string("question"),
      multiSelect: question.flag("multiSelect"),
      options: question.objects("options").map((option) => ({
        label: option.string("label"),
        description: option.string("description"),
      })),
    }));
  }

  async answerQuestion(threadId: string, requestId: string, answers: Answers): Promise<void> {
    await this.#call("t3_pending_request", { action: "respond", threadId, requestId, answers });
  }

  #activity(threadId: string, beforePosition?: number): Promise<ToolResult> {
    return this.#call("t3_thread_read", {
      threadId,
      view: "activity",
      limit: 100,
      runLimit: 1,
      maxCharsPerItem: 2_000,
      beforePosition,
    });
  }

  async #inFull(threadId: string, item: ToolResult): Promise<ThreadItem> {
    const full = threadItem(item);
    let text = full.text;
    let cut = item;
    for (let page = 1; cut.flag("textTruncated") && page < MAX_TEXT_PAGES; page++) {
      const result = await this.#call("t3_thread_read", {
        threadId,
        itemId: full.itemId,
        textOffset: cut.number("nextTextOffset"),
        maxCharsPerItem: TEXT_PAGE_CHARS,
      });
      const [next] = result.objects("items");
      if (next === undefined) break;
      text += next.optionalString("text") ?? "";
      cut = next;
    }
    return { ...full, text };
  }

  async #call(name: string, args: object, timeout = CALL_TIMEOUT_MS): Promise<ToolResult> {
    const client = this.#client;
    if (client === undefined) throw new HostUnreachableError("The gateway is not connected.");
    try {
      const result = await client.callTool({ name, arguments: { ...args } }, { timeout });
      if (result.isError === true) throw refusal(name, result.content);
      return new ToolResult(name, result.structuredContent);
    } catch (error) {
      throw this.#failure(client, error);
    }
  }
}
