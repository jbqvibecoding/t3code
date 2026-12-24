import { FILE_PATHS, type TaskFiles } from "../fileApi.ts";
import {
  type Answers,
  type HostAgent,
  HostConnection,
  type JsonSchema,
  type ModelChoice,
} from "../hostConnection.ts";
import { beginSignIn, completeSignIn, type CredentialStore, endSignIn } from "../hostOAuth.ts";
import type { Task, TaskStatus, WaitingOn } from "../taskStore.ts";
import { type HostContact, type TaskNotice, TaskTracker } from "../taskTracker.ts";
import type { ComputerLinks } from "./computerLinks.ts";
import { newConnectCode, typedCode } from "./connectCodes.ts";
import { LinkCallError, LinkCalls } from "./linkCalls.ts";
import type { ComputerNoticeType, NoticeDelivery } from "./noticeDelivery.ts";
import { type Phone, PhoneLine } from "./phoneLine.ts";
import type { ComputerRecord, ServiceDatabase, TaskRecord } from "./serviceDatabase.ts";
import { Files } from "./taskFiles.ts";

/** `offline` says nothing about whether its agents still work. */
export type ComputerStatus = "online" | "offline" | "sign_in_required";

export interface ComputerView {
  readonly id: string;
  readonly name: string;
  readonly status: ComputerStatus;
  /**
   * The page to give the user, for the first sign-in and for each later one. Absent for a computer
   * that connects by itself, which never needs another.
   */
  readonly connectUrl?: string;
  /** ISO time. Absent before the first sign-in. */
  readonly signInEndsAt?: string;
  readonly unfinishedTasks: number;
  /** Only known while the computer is online. */
  readonly agents?: ReadonlyArray<HostAgent>;
}

export interface ConnectLink {
  /** The page to give the user. It connects one computer, once. */
  readonly connectUrl: string;
  /** ISO time. */
  readonly expiresAt: string;
}

export interface TaskView {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
  /** Where the user approves what it asks: on their phone, or in T3 Code for one added by address. */
  readonly link: string | undefined;
  readonly waitingOn: ReadonlyArray<WaitingOn>;
  readonly reply: string | undefined;
  readonly output: unknown;
  readonly problem: string | undefined;
  readonly computer: {
    readonly id: string;
    readonly name: string;
    readonly status: ComputerStatus;
  };
}

type ServiceErrorCode =
  | "not_found"
  | "no_computer"
  | "choose_computer"
  | "turn_on_t3_connect"
  | "not_t3_connect"
  | "files_stay_there";

/** The agent asked for something that cannot be done, and `code` says why. */
export class ServiceError extends Error {
  override readonly name = "ServiceError";
  readonly code: ServiceErrorCode;

  constructor(code: ServiceErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ComputersOptions {
  readonly database: ServiceDatabase;
  readonly notices: NoticeDelivery;
  readonly links: ComputerLinks;
  /** Where users reach the service. */
  readonly publicUrl: string;
  /** What users call the agent. At most 40 characters, or T3 Code cuts the account name off. */
  readonly agentName: string;
  /** The domains a computer's address may be under. */
  readonly computerDomains: ReadonlyArray<string>;
  readonly onError: (error: unknown) => void;
}

interface Computer {
  record: ComputerRecord;
  readonly credentials: CredentialStore;
  readonly connection: HostConnection;
  readonly tracker: TaskTracker;
  offlineTimer: NodeJS.Timeout | undefined;
}

/** A laptop that wakes up or changes networks is back before this. */
const OFFLINE_GRACE_MS = 2 * 60_000;
const CHECK_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const SIGN_IN_ENDING_MS = 3 * DAY_MS;
const KEEP_MS = 30 * DAY_MS;

/** The computer signs its calls in by itself, for as long as it holds its link. */
const linkedCredentials = (id: string): CredentialStore => ({
  loadCredentials: async () => ({ signIn: { id, accessToken: "linked" } }),
  saveCredentials: async () => undefined,
});

/** Its first sentence, for a task that the agent gave no title. */
function titleOf(message: string): string {
  const sentences = message.split(/[。！？\n]|[.!?]\s/);
  const first = sentences.find((sentence) => sentence.trim() !== "") ?? message;
  // By characters, because half an emoji would not come back from the Host as it was sent.
  const characters = [...first.trim()];
  return characters.length > 50 ? `${characters.slice(0, 49).join("")}…` : characters.join("");
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The MCP URL of the computer that a pasted address belongs to. Only T3 Connect's own domain is
 * let through, whose names lead to users' computers and never into the service's network.
 */
function computerAddress(pasted: string, domains: ReadonlyArray<string>): string {
  const url = URL.parse(pasted.trim());
  const isLocal = url !== null && LOOPBACK.has(url.hostname);
  const allowed =
    url !== null &&
    (url.protocol === "https:" || (isLocal && url.protocol === "http:")) &&
    domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  if (allowed) return `${url.origin}/mcp`;
  if (isLocal || url?.protocol === "http:") {
    throw new ServiceError(
      "turn_on_t3_connect",
      "This address only works on that computer. Turn on T3 Connect in T3 Code's Settings → Sharing & access, then copy the MCP URL again.",
    );
  }
  throw new ServiceError(
    "not_t3_connect",
    "This is not a T3 Connect address. In T3 Code, open Settings → Sharing & access, turn on T3 Connect and copy the MCP URL.",
  );
}

/** Every user's computers, each with its own connection and its own tasks. */
export class Computers {
  readonly #options: ComputersOptions;
  readonly #computers = new Map<string, Computer>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: ComputersOptions) {
    this.#options = options;
  }

  /** Picks up where the last run left off, without waiting for computers that are off. */
  open(): void {
    const { database, onError } = this.#options;
    for (const record of database.computers()) this.#follow(this.#add(record)).catch(onError);
    const check = () => void this.#check().catch(onError);
    check();
    this.#timer = setInterval(check, CHECK_MS);
  }

  async close(): Promise<void> {
    clearInterval(this.#timer);
    await Promise.all(
      this.#computers.values().map(({ offlineTimer, tracker }) => {
        clearTimeout(offlineTimer);
        return tracker.close();
      }),
    );
  }

  /** The computer behind a sign-in page, whose address holds its id as the secret. */
  record(id: string): ComputerRecord | undefined {
    const record = this.#computers.get(id)?.record;
    return record?.isLinked ? undefined : record;
  }

  /** Lets whoever opens it connect one computer to this user's account. */
  connectLink(userId: string, accountName: string): ConnectLink {
    const { database, publicUrl } = this.#options;
    const code = newConnectCode();
    const expiresAt = Date.now() + DAY_MS;
    database.addInvitation(code, { userId, accountName, expiresAt });
    return {
      connectUrl: `${publicUrl}/link/${code}`,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /** The code behind what someone typed, or undefined when it is wrong, used or too old. */
  usableCode(typed: string): string | undefined {
    const code = typedCode(typed);
    return this.#options.database.invitation(code) === undefined ? undefined : code;
  }

  /** The name of the account a code is for. Undefined as `usableCode`. */
  accountOf(code: string): string | undefined {
    return this.#options.database.invitation(typedCode(code))?.accountName;
  }

  /**
   * Uses a code up for the computer that will come back with `secret`, and returns its id.
   * Undefined as `usableCode`.
   */
  link(code: string, secret: string, name: string): string | undefined {
    const record = this.#options.database.linkComputer(typedCode(code), secret, name);
    if (record !== undefined && !this.#computers.has(record.id)) this.#add(record);
    return record?.id;
  }

  linkedWith(secret: string): ComputerRecord | undefined {
    return this.#options.database.linkedComputer(secret);
  }

  /** What a phone's page talks to. Undefined unless it is a linked computer's. */
  phoneLine(id: string, phone: Phone): PhoneLine | undefined {
    const record = this.#computers.get(id)?.record;
    if (record?.isLinked !== true) return undefined;
    return new PhoneLine(record.host, this.#options.links.fetch(id), phone);
  }

  phoneTask(
    id: string,
    taskId: string,
  ): { readonly computer: ComputerRecord; readonly task: Task } | undefined {
    const computer = this.#computer(id).record;
    const found = this.#options.database.task(computer.userId, taskId);
    return found?.computerId === id ? { computer, task: found.task } : undefined;
  }

  /** A linked computer can be called from now on. */
  linkOpened(id: string): void {
    void this.#follow(this.#computer(id)).catch(this.#options.onError);
  }

  /** Its user disconnected it there, or it has been gone for too long. */
  async unlink(id: string): Promise<void> {
    const computer = this.#computer(id);
    const view: ComputerView = { ...(await this.view(id)), status: "offline" };
    this.#tellComputer(computer.record, "computer.disconnected", id, view);
    await this.#forget(computer);
  }

  add(userId: string, pasted: string, accountName: string): Promise<ComputerView> {
    const { database, computerDomains } = this.#options;
    const host = computerAddress(pasted, computerDomains);
    const name = new URL(host).hostname;
    const record = database.addComputer({ userId, host, accountName, name });
    const known = this.#computers.get(record.id);
    if (known === undefined) this.#add(record);
    else known.record = record;
    return this.view(record.id);
  }

  async list(userId: string): Promise<ReadonlyArray<ComputerView>> {
    return Promise.all(this.#of(userId).map((computer) => this.#viewWithAgents(computer)));
  }

  /**
   * Disconnects it and forgets everything about it. Its agents work on, in the user's own hands.
   * Returns whether T3 Code was told, without which the sign-in stays listed there until it ends.
   */
  async remove(userId: string, id: string): Promise<{ readonly signedOut: boolean }> {
    const computer = this.#mine(userId, id);
    const { record, credentials } = computer;
    const signIn = (await credentials.loadCredentials())?.signIn;
    await this.#forget(computer);
    if (record.isLinked || signIn === undefined) return { signedOut: true };
    const signedOut = await endSignIn(record.host, signIn).then(
      () => true,
      () => false,
    );
    return { signedOut };
  }

  async #forget({ record, offlineTimer, tracker }: Computer): Promise<void> {
    this.#computers.delete(record.id);
    clearTimeout(offlineTimer);
    await tracker.close();
    this.#options.links.end(record.id);
    this.#options.database.removeComputer(record.id);
  }

  /** Returns the T3 Code page where the user approves. */
  async beginSignIn(id: string): Promise<URL> {
    const { record, credentials } = this.#computer(id);
    const { agentName } = this.#options;
    return beginSignIn({
      host: record.host,
      credentials,
      redirectUrl: `${this.#connectUrl(id)}/done`,
      // Whoever approves sees whose account it is, and so does not join a stranger's by mistake.
      clientName: `${agentName} (${record.accountName})`,
    });
  }

  async finishSignIn(id: string, callbackUrl: string): Promise<void> {
    const computer = this.#computer(id);
    const { record, credentials } = computer;
    const previous = (await credentials.loadCredentials())?.signIn;
    await completeSignIn({ host: record.host, credentials, callbackUrl });
    void (async () => {
      await this.#follow(computer);
      // Only now: the connection that still used it would have reported its end.
      if (previous !== undefined) await endSignIn(record.host, previous);
    })().catch(this.#options.onError);
  }

  async startTask(
    userId: string,
    request: {
      readonly id?: string | undefined;
      readonly computerId?: string | undefined;
      readonly title?: string | undefined;
      readonly message: string;
      readonly model?: ModelChoice | undefined;
      readonly outputSchema?: JsonSchema | undefined;
    },
  ): Promise<TaskView> {
    const { id, computerId, title, message, model, outputSchema } = request;
    const known = id === undefined ? undefined : this.#options.database.task(userId, id);
    const computer = known ? this.#computer(known.computerId) : this.#choose(userId, computerId);
    const task = await computer.tracker.start({
      title: title ?? titleOf(message),
      message,
      ...(id === undefined ? {} : { id }),
      ...(model === undefined ? {} : { model }),
      ...(outputSchema === undefined ? {} : { outputSchema }),
    });
    return this.#taskView(computer, task);
  }

  tasks(userId: string): Promise<ReadonlyArray<TaskView>> {
    const recent = this.#options.database.recentTasks(userId);
    return Promise.all(
      recent.map(({ computerId, task }) => this.#taskView(this.#computer(computerId), task)),
    );
  }

  task(userId: string, taskId: string): Promise<TaskView> {
    const { computer, task } = this.#myTask(userId, taskId);
    return this.#taskView(computer, task);
  }

  async followUp(userId: string, taskId: string, message: string, id?: string): Promise<TaskView> {
    const { computer } = this.#myTask(userId, taskId);
    // The Host knows a message by its id alone, whichever task it is for.
    const requestId = id === undefined ? undefined : `${taskId}:${id}`;
    return this.#taskView(computer, await computer.tracker.followUp(taskId, message, requestId));
  }

  async answer(userId: string, taskId: string, key: string, answers: Answers): Promise<TaskView> {
    const { computer } = this.#myTask(userId, taskId);
    return this.#taskView(computer, await computer.tracker.answer(taskId, key, answers));
  }

  async stop(userId: string, taskId: string): Promise<TaskView> {
    const { computer } = this.#myTask(userId, taskId);
    return this.#taskView(computer, await computer.tracker.stop(taskId));
  }

  /** What a task has made so far. */
  async files(userId: string, taskId: string): Promise<TaskFiles> {
    const { calls, threadId } = this.#fileSource(userId, taskId);
    if (threadId === undefined) return { files: [], isCut: false };
    return calls.ask(FILE_PATHS.list, { threadId }, Files);
  }

  async file(userId: string, taskId: string, path: string, signal: AbortSignal): Promise<Response> {
    const { calls, threadId } = this.#fileSource(userId, taskId);
    if (threadId === undefined) throw new LinkCallError("unknown");
    return calls.open(FILE_PATHS.read, { threadId, path }, signal);
  }

  #fileSource(userId: string, taskId: string) {
    const { computer, task } = this.#myTask(userId, taskId);
    const { id, host, isLinked } = computer.record;
    if (!isLinked) {
      throw new ServiceError(
        "files_stay_there",
        "Files can only be fetched from a computer that was connected with a connect link. This one was added by its address.",
      );
    }
    return {
      calls: new LinkCalls(host, this.#options.links.fetch(id)),
      threadId: task.threadId,
    };
  }

  async view(id: string): Promise<ComputerView> {
    const computer = this.#computer(id);
    const { record, credentials } = computer;
    const endsAt = (await credentials.loadCredentials())?.signIn?.expiresAt;
    return {
      id,
      name: record.name,
      status: await this.#status(computer),
      ...(record.isLinked ? {} : { connectUrl: this.#connectUrl(id) }),
      ...(endsAt === undefined ? {} : { signInEndsAt: new Date(endsAt).toISOString() }),
      unfinishedTasks: this.#options.database.countUnfinished(id),
    };
  }

  #add(record: ComputerRecord): Computer {
    const { database, links, agentName, onError } = this.#options;
    const store = database.storeOf(record);
    const credentials = record.isLinked ? linkedCredentials(record.id) : store;
    const connection = new HostConnection({
      host: record.host,
      credentials,
      clientName: agentName,
      ...(record.isLinked ? { fetch: links.fetch(record.id) } : {}),
    });
    const computer: Computer = {
      record,
      credentials,
      connection,
      tracker: new TaskTracker({
        connection,
        tasks: store,
        notify: (notice) => this.#tellTask(computer, notice),
        onContact: (contact) => void this.#contactChanged(computer, contact).catch(onError),
        onError,
      }),
      offlineTimer: undefined,
    };
    this.#computers.set(record.id, computer);
    return computer;
  }

  async #follow(computer: Computer): Promise<void> {
    if ((await computer.connection.signInId()) === undefined) return;
    // A tracker starts out as lost and only reports what changes.
    this.#watchOffline(computer);
    await computer.tracker.open();
  }

  #watchOffline(computer: Computer): void {
    clearTimeout(computer.offlineTimer);
    computer.offlineTimer = setTimeout(() => {
      void this.#tellOffline(computer).catch(this.#options.onError);
    }, OFFLINE_GRACE_MS);
  }

  async #contactChanged(computer: Computer, contact: HostContact): Promise<void> {
    if (contact === "lost") return this.#watchOffline(computer);
    clearTimeout(computer.offlineTimer);
    const { connection, record } = computer;
    const signInId = String(await connection.signInId());
    if (contact === "sign_in_required") {
      const view = await this.view(record.id);
      this.#tellComputer(record, "computer.sign_in_required", signInId, view);
      return;
    }
    // Only shown to the user, so a Host that does not tell keeps the name it had.
    const name = await connection.hostName().catch(() => record.name);
    this.#options.database.renameComputer(record.id, name);
    computer.record = { ...computer.record, name };
    const view = await this.#viewWithAgents(computer);
    const isNew = this.#tellComputer(record, "computer.connected", signInId, view);
    if (!isNew && this.#wasToldOffline(record.id)) {
      this.#tellComputer(record, "computer.online", String(Date.now()), view);
    }
  }

  /** Only when it matters to the user: a computer without work may be off. */
  async #tellOffline({ record, tracker }: Computer): Promise<void> {
    if (tracker.contact !== "lost" || this.#wasToldOffline(record.id)) return;
    const view = await this.view(record.id);
    if (view.unfinishedTasks === 0) return;
    this.#tellComputer(record, "computer.offline", String(Date.now()), view);
  }

  #wasToldOffline(computerId: string): boolean {
    const types = ["computer.offline", "computer.online", "computer.connected"];
    return this.#options.database.lastNoticeType(computerId, types) === "computer.offline";
  }

  /** Tells it once per `occasion`. Returns false when that was told before. */
  #tellComputer(
    { id, userId }: ComputerRecord,
    type: ComputerNoticeType,
    occasion: string,
    computer: ComputerView,
  ): boolean {
    return this.#options.notices.tell(id, `${type} ${occasion}`, { type, userId, computer });
  }

  async #tellTask(computer: Computer, notice: TaskNotice): Promise<void> {
    const { id: computerId, userId } = computer.record;
    const task = await this.#taskView(computer, notice.task);
    if (notice.kind === "waiting") {
      const { waitingOn } = notice;
      const news = `waiting ${task.id} ${waitingOn.key}`;
      this.#options.notices.tell(computerId, news, {
        type: "task.waiting",
        userId,
        task,
        waitingOn,
      });
    } else {
      const news = `finished ${task.id} ${notice.task.requestId}`;
      this.#options.notices.tell(computerId, news, { type: "task.finished", userId, task });
    }
  }

  async #check(): Promise<void> {
    const { database } = this.#options;
    database.forgetBefore(Date.now() - KEEP_MS);
    for (const { record, tracker } of this.#computers.values()) {
      if (record.isLinked && tracker.contact === "connected") database.sawComputer(record.id);
    }
    for (const id of database.computersGoneSince(Date.now() - KEEP_MS)) await this.unlink(id);
    for (const { credentials, record } of this.#computers.values()) {
      const signIn = (await credentials.loadCredentials())?.signIn;
      const left = (signIn?.expiresAt ?? Number.POSITIVE_INFINITY) - Date.now();
      if (signIn === undefined || left > SIGN_IN_ENDING_MS || left < 0) continue;
      const view = await this.view(record.id);
      this.#tellComputer(record, "computer.sign_in_ending", signIn.id, view);
    }
  }

  async #status({ credentials, tracker }: Computer): Promise<ComputerStatus> {
    const signedIn = (await credentials.loadCredentials())?.signIn !== undefined;
    if (!signedIn || tracker.contact === "sign_in_required") return "sign_in_required";
    return tracker.contact === "connected" ? "online" : "offline";
  }

  async #viewWithAgents(computer: Computer): Promise<ComputerView> {
    const view = await this.view(computer.record.id);
    if (view.status !== "online") return view;
    // It can go away in between, and is then as good as offline.
    const agents = await computer.connection.agents().catch(() => undefined);
    return agents === undefined ? { ...view, status: "offline" } : { ...view, agents };
  }

  async #taskView(computer: Computer, task: Task): Promise<TaskView> {
    const { id, title, status, link, waitingOn, reply, output, problem } = task;
    const { id: computerId, name, isLinked } = computer.record;
    return {
      id,
      title,
      status,
      link: isLinked ? `${this.#options.publicUrl}/computers/${computerId}/tasks/${id}` : link,
      waitingOn,
      reply,
      output,
      problem,
      computer: { id: computerId, name, status: await this.#status(computer) },
    };
  }

  #connectUrl(id: string): string {
    return `${this.#options.publicUrl}/connect/${id}`;
  }

  #of(userId: string): ReadonlyArray<Computer> {
    return [...this.#computers.values()].filter(({ record }) => record.userId === userId);
  }

  #computer(id: string): Computer {
    const computer = this.#computers.get(id);
    if (computer === undefined) throw new ServiceError("not_found", "There is no such computer.");
    return computer;
  }

  /** Another user's computer reads as one that does not exist. */
  #mine(userId: string, id: string): Computer {
    const computer = this.#computers.get(id);
    if (computer?.record.userId !== userId) {
      throw new ServiceError("not_found", "This user has no such computer.");
    }
    return computer;
  }

  #choose(userId: string, computerId: string | undefined): Computer {
    if (computerId !== undefined) return this.#mine(userId, computerId);
    const [computer, another] = this.#of(userId);
    if (computer === undefined) {
      throw new ServiceError("no_computer", "This user has not added a computer.");
    }
    if (another !== undefined) {
      throw new ServiceError("choose_computer", "This user has several computers. Say which one.");
    }
    return computer;
  }

  #myTask(userId: string, taskId: string): { computer: Computer; task: TaskRecord["task"] } {
    const record = this.#options.database.task(userId, taskId);
    if (record === undefined) throw new ServiceError("not_found", "This user has no such task.");
    return { computer: this.#computer(record.computerId), task: record.task };
  }
}
