import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStreamConsumers from "node:stream/consumers";

import type { TaskFiles } from "./fileApi.ts";
import type { Answers, ModelChoice, Question } from "./hostConnection.ts";
import type { ComputerView, ConnectLink, TaskView } from "./service/computers.ts";
import { startDispatchService } from "./service/dispatchService.ts";
import { type Notice, signNotice } from "./service/noticeDelivery.ts";
import type { PageSettings } from "./service/serviceSettings.ts";
import type { WaitingOn } from "./taskStore.ts";

const HELP = `
  /connect              连接一台电脑
  直接打字              派一个新任务。agent 正在提问时，就是回答它
  /more <内容>          给最近的任务追加说明
  /files                取回最近的任务做的文件。任务结束时会自动取
  /stop                 停止最近的任务
  /tasks                看最近的任务
  /computers            看电脑，以及上面有哪些 agent 和模型
  /model <agent>/<模型>  之后的任务用这个模型。不写就恢复默认
  /disconnect           断开电脑，并删除它的任务记录
  /quit                 退出。任务会在电脑上继续，下次打开能接上
`;

const STATUS: Readonly<Record<TaskView["status"], string>> = {
  launching: "等待开始",
  running: "进行中",
  waiting_approval: "等你批准",
  waiting_answer: "等你回答",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
};

/** The service words its errors for a language model. This chat has none, so it says the usual ones. */
const PROBLEMS: Readonly<Record<string, string>> = {
  no_computer: "还没有连接电脑。输入 /connect，在要连接的电脑上打开给你的链接。",
  computer_offline: "电脑没有响应。等它连上后再试一次。",
};

const MAX_SAVED_FILES = 20;

/** The service as the agent's own code calls it, for one user. */
class ServiceApi {
  readonly #url: string;
  readonly #apiKey: string;

  constructor(serviceUrl: string, apiKey: string) {
    this.#url = `${serviceUrl}/v1/users/me`;
    this.#apiKey = apiKey;
  }

  async fetch(method: string, path: string, body?: object): Promise<Response> {
    const response = await fetch(`${this.#url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.#apiKey}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.ok) return response;
    const { error } = (await response.json()) as { error: { code: string; message: string } };
    throw new Error(PROBLEMS[error.code] ?? error.message);
  }

  async call<Result>(method: string, path: string, body?: object): Promise<Result> {
    return (await (await this.fetch(method, path, body)).json()) as Result;
  }
}

/** Sent once a line answered each question. */
interface AskedQuestions {
  readonly task: TaskView;
  readonly key: string;
  readonly questions: ReadonlyArray<Question>;
  readonly answers: Record<string, string | ReadonlyArray<string>>;
}

/**
 * Plays the user's agent in a terminal, over the same HTTP API and signed callbacks a real one
 * uses. A real agent has a language model where this has commands.
 */
class DemoChat {
  readonly #terminal: NodeReadline.Interface;
  readonly #service: ServiceApi;
  /** Gets a folder for each task that made files. */
  readonly #filesFolder: string;
  readonly #asked: Array<AskedQuestions> = [];
  /** The keys of what the user was asked, and the ids of tasks they saw end. */
  readonly #shown = new Set<string>();
  #computer: ComputerView | undefined;
  #latestTaskId: string | undefined;
  #model: ModelChoice | undefined;
  #isOver = false;

  constructor(terminal: NodeReadline.Interface, service: ServiceApi, filesFolder: string) {
    this.#terminal = terminal;
    terminal.once("close", () => {
      this.#isOver = true;
    });
    this.#service = service;
    this.#filesFolder = filesFolder;
  }

  async run(): Promise<void> {
    // Taken before anything is awaited: Node drops the lines that nobody reads yet.
    const lines = this.#terminal[Symbol.asyncIterator]();
    this.#say("示范聊天：这里代替你的 agent，用同样的接口派活。/help 看全部命令。");
    await this.#pickComputer();
    if (this.#computer === undefined) await this.#connect();
    else this.#say(`任务会派给 ${this.#computer.name}。`);
    // An earlier chat already took these notices, so they do not come again.
    for (const task of (await this.#tasks()).toReversed()) {
      this.#latestTaskId = task.id;
      for (const waitingOn of task.waitingOn) this.#showWaiting(task, waitingOn);
    }
    this.#terminal.prompt();
    for await (const line of lines) {
      const text = line.trim();
      if (text === "/quit") return;
      if (text !== "") await this.#take(text).catch(this.#sayWhy);
      this.#terminal.prompt();
    }
  }

  /** What the service calls back with. Its next notice waits until this returns. */
  notice(notice: Notice): void {
    if (notice.type === "task.waiting") return this.#showWaiting(notice.task, notice.waitingOn);
    if (notice.type === "task.finished") {
      this.#showResult(notice.task);
      void this.#saveFiles(notice.task.id).catch(this.#sayWhy);
      return;
    }
    const { id, name, unfinishedTasks, agents = [] } = notice.computer;
    if (notice.type === "computer.connected") {
      const usable = agents.filter((agent) => agent.problems.length === 0);
      this.#computer = notice.computer;
      this.#say(`✓ 已连接 ${name}。`);
      this.#say(
        usable.length === 0
          ? "它还没有能用的 agent。先在电脑程序里登录一个，比如 Claude Code。/computers 看原因。"
          : `能用的 agent：${usable.map((agent) => agent.name).join("、")}\n直接输入要做的事就能派活。/computers 看有哪些模型。`,
      );
    } else if (notice.type === "computer.disconnected") {
      this.#say(`${name} 断开了连接，它的任务记录也删了。输入 /connect 可以重新连接。`);
      if (this.#computer?.id === id) void this.#moveOn().catch(this.#sayWhy);
    } else if (notice.type === "computer.offline") {
      this.#say(`${name} 掉线了，还有 ${unfinishedTasks} 个任务没做完。连上后会接着跟踪。`);
    } else if (notice.type === "computer.online") {
      this.#say(`${name} 又连上了。`);
    }
  }

  #take(text: string): Promise<void> {
    const [command = "", ...words] = text.split(/\s+/);
    if (command === "/connect") return this.#connect();
    if (command === "/more") return this.#followUp(text.slice(command.length).trim());
    if (command === "/files") return this.#fetchFiles();
    if (command === "/stop") return this.#stop();
    if (command === "/tasks") return this.#listTasks();
    if (command === "/computers") return this.#listComputers();
    if (command === "/model") return this.#chooseModel(words.join(" "));
    if (command === "/disconnect") return this.#disconnect();
    if (command.startsWith("/")) {
      this.#say(HELP);
      return Promise.resolve();
    }
    return this.#asked.length > 0 ? this.#answer(text) : this.#start(text);
  }

  async #computers(): Promise<ReadonlyArray<ComputerView>> {
    const { computers } = await this.#service.call<{ computers: Array<ComputerView> }>(
      "GET",
      "/computers",
    );
    return computers;
  }

  /** The one that was connected last gets the tasks. */
  async #pickComputer(): Promise<void> {
    this.#computer = (await this.#computers()).at(-1);
  }

  /** The computer is gone, and its tasks with it. */
  async #moveOn(): Promise<void> {
    this.#latestTaskId = undefined;
    this.#asked.length = 0;
    await this.#pickComputer();
  }

  async #connect(): Promise<void> {
    const { connectUrl } = await this.#service.call<ConnectLink>("POST", "/connect-links", {
      accountName: "你自己",
    });
    this.#say(
      `在要连接的电脑上打开这个链接：\n  ${connectUrl}\n只能用一次，24 小时内有效。/connect 换一个新的。`,
    );
  }

  async #start(message: string): Promise<void> {
    const task = await this.#service.call<TaskView>("POST", "/tasks", {
      // With an id, asking again after a lost answer does not start it twice.
      id: NodeCrypto.randomUUID(),
      computerId: this.#computer?.id,
      message,
      model: this.#model,
    });
    this.#latestTaskId = task.id;
    const { name, status } = task.computer;
    if (task.status === "launching") {
      this.#say(status === "online" ? "记下了，马上开始。" : `记下了。${name} 连上后就开始。`);
    } else if (!this.#shown.has(task.id)) {
      this.#say(`已派给 ${name}：${task.title}`);
    }
  }

  async #followUp(message: string): Promise<void> {
    const task = await this.#service.call<TaskView>("POST", `/tasks/${this.#latest()}/messages`, {
      id: NodeCrypto.randomUUID(),
      message,
    });
    this.#say(`已追加到：${task.title}`);
  }

  async #stop(): Promise<void> {
    const path = `/tasks/${this.#latest()}/stop`;
    const task = await this.#service.call<TaskView>("POST", path);
    this.#say(`${task.title}：${task.status === "stopped" ? "已停止" : "正在停止"}`);
  }

  #latest(): string {
    if (this.#latestTaskId === undefined) throw new Error("还没有派过任务。");
    return this.#latestTaskId;
  }

  async #fetchFiles(): Promise<void> {
    if ((await this.#saveFiles(this.#latest())) === 0) this.#say("这个任务没有做文件。");
  }

  /** Returns how many. A real agent would send them to its user. */
  async #saveFiles(taskId: string): Promise<number> {
    const { files } = await this.#service.call<TaskFiles>("GET", `/tasks/${taskId}/files`);
    if (files.length === 0) return 0;
    const folder = NodePath.join(this.#filesFolder, taskId);
    const newest = files.slice(0, MAX_SAVED_FILES);
    for (const { path } of newest) {
      const target = NodePath.resolve(folder, path);
      // The names come from the computer, which this machine need not trust.
      if (!target.startsWith(folder + NodePath.sep))
        throw new Error(`文件名不对劲，没有取：${path}`);
      const { body } = await this.#service.fetch(
        "GET",
        `/tasks/${taskId}/file?path=${encodeURIComponent(path)}`,
      );
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      await NodeFSP.writeFile(target, body ?? "");
    }
    const rest = files.length > newest.length ? `\n  只取了最新的 ${newest.length} 个。` : "";
    this.#say(
      `取回的文件在 ${folder}：\n${newest.map(({ path }) => `  ${path}`).join("\n")}${rest}`,
    );
    return newest.length;
  }

  async #tasks(): Promise<ReadonlyArray<TaskView>> {
    return (await this.#service.call<{ tasks: Array<TaskView> }>("GET", "/tasks")).tasks;
  }

  async #listTasks(): Promise<void> {
    const lines = (await this.#tasks()).map((task) => `  [${STATUS[task.status]}] ${task.title}`);
    this.#say(lines.length === 0 ? "还没有派过任务。" : lines.join("\n"));
  }

  async #listComputers(): Promise<void> {
    const computers = await this.#computers();
    for (const { name, status, agents = [] } of computers) {
      this.#say(`${name}：${status === "online" ? "在线" : "不在线"}`);
      const usableFirst = agents.toSorted((one, two) => one.problems.length - two.problems.length);
      for (const { name: agent, instanceId, models, problems } of usableFirst) {
        if (problems.length > 0) this.#say(`  ${agent}：${problems.join(" ")}`);
        else this.#say([`  ${agent}`, ...models.map((id) => `    ${instanceId}/${id}`)].join("\n"));
      }
    }
    if (computers.length === 0) this.#say(PROBLEMS.no_computer ?? "");
  }

  async #chooseModel(choice: string): Promise<void> {
    const slash = choice.indexOf("/");
    this.#model =
      slash < 1
        ? undefined
        : { instanceId: choice.slice(0, slash), model: choice.slice(slash + 1) };
    this.#say(this.#model === undefined ? "之后用电脑上的默认模型。" : `之后的任务用 ${choice}。`);
  }

  async #disconnect(): Promise<void> {
    if (this.#computer === undefined) throw new Error(PROBLEMS.no_computer);
    const { id, name } = this.#computer;
    await this.#service.call("DELETE", `/computers/${id}`);
    this.#say(`已断开 ${name}。`);
    await this.#moveOn();
  }

  #showWaiting(task: TaskView, waitingOn: WaitingOn): void {
    if (this.#shown.has(waitingOn.key)) return;
    this.#shown.add(waitingOn.key);
    if (waitingOn.kind !== "answer") {
      const isApproval = waitingOn.kind === "approval";
      const what = isApproval ? "agent 想做这一步，要你批准" : "agent 要你填一个密钥";
      this.#say(`${what}：\n\n${indent(waitingOn.request)}\n`);
      this.#say(`只有你能${isApproval ? "批准" : "填"}，打开：${task.link ?? task.title}`);
      return;
    }
    const { key, questions } = waitingOn;
    this.#asked.push({ task, key, questions, answers: {} });
    if (this.#asked.length === 1) this.#ask();
  }

  #showResult(task: TaskView): void {
    const { id, status, reply, problem } = task;
    this.#shown.add(id);
    const mark = status === "completed" ? "✓" : "✗";
    const why = problem === undefined ? "" : `：${problem}`;
    this.#say(`\n${mark} [${STATUS[status]}] ${task.title}${why}`);
    if (reply !== undefined) this.#say(`\n${indent(reply)}\n`);
    this.#dropQuestions(id);
  }

  /** It ended, or its user answered in the program on the computer. */
  #dropQuestions(taskId: string): void {
    const [current] = this.#asked;
    const open = this.#asked.filter((asked) => asked.task.id !== taskId);
    this.#asked.splice(0, this.#asked.length, ...open);
    if (open[0] !== current) this.#ask();
  }

  #ask(): void {
    const [asked] = this.#asked;
    const next = asked?.questions.find(({ id }) => asked.answers[id] === undefined);
    if (asked === undefined || next === undefined) return;
    const options = next.options.map(({ label, description }, index) => {
      const more = description === "" || description === label ? "" : `：${description}`;
      return `  ${index + 1}. ${label}${more}`;
    });
    this.#say([`agent 问（${asked.task.title}）：${next.question}`, ...options].join("\n"));
    this.#say(next.multiSelect ? "输入编号，可以选多个，或直接打字：" : "输入编号，或直接打字：");
  }

  async #answer(typed: string): Promise<void> {
    const [asked] = this.#asked;
    const question = asked?.questions.find(({ id }) => asked.answers[id] === undefined);
    if (asked === undefined || question === undefined) return;
    asked.answers[question.id] = chosen(question, typed);
    if (asked.questions.some(({ id }) => asked.answers[id] === undefined)) return this.#ask();
    this.#asked.shift();
    const { task, key } = asked;
    const answers: Answers = asked.answers;
    try {
      await this.#service.call("POST", `/tasks/${task.id}/answers`, { key, answers });
      this.#say("已回答，agent 接着做。");
    } finally {
      this.#ask();
    }
  }

  readonly #sayWhy = (error: Error): void => this.#say(error.message);

  /** Keeps what the user is typing below what comes in. */
  #say(text: string): void {
    if (this.#isOver) return;
    const isTyping = process.stdout.isTTY && this.#terminal.line !== undefined;
    if (isTyping) {
      NodeReadline.cursorTo(process.stdout, 0);
      NodeReadline.clearScreenDown(process.stdout);
    }
    process.stdout.write(`${text}\n`);
    if (isTyping) this.#terminal.prompt(true);
  }
}

const indent = (text: string) => text.replaceAll(/^/gm, "  ");

/** Numbers stand for the options they label; anything else is the user's own words. */
function chosen({ options, multiSelect }: Question, typed: string): string | ReadonlyArray<string> {
  const picked = typed.split(/[\s,，、]+/).map((part) => options[Number(part) - 1]?.label);
  const labels = picked.filter((label) => label !== undefined);
  if (labels.length < picked.length) return typed;
  return multiSelect ? labels : (labels[0] ?? typed);
}

async function keptKey(file: string): Promise<Buffer> {
  const saved = await NodeFSP.readFile(file, "utf8").catch(() => undefined);
  if (saved !== undefined) return Buffer.from(saved, "base64");
  const key = NodeCrypto.randomBytes(32);
  await NodeFSP.writeFile(file, key.toString("base64"), { mode: 0o600, flag: "wx" });
  return key;
}

/** Runs the service, and chats with the person at this terminal in the agent's place. */
export async function demoChat(
  folder: string,
  settings: PageSettings,
  onError: (error: unknown) => void,
): Promise<void> {
  await NodeFSP.mkdir(folder, { recursive: true, mode: 0o700 });
  const apiKey = NodeCrypto.randomBytes(32).toString("hex");
  const callbackSecret = NodeCrypto.randomBytes(32);
  const chat = Promise.withResolvers<DemoChat>();

  const receiver = NodeHttp.createServer(async (request, response) => {
    const body = await NodeStreamConsumers.text(request);
    const {
      "webhook-id": id,
      "webhook-timestamp": time,
      "webhook-signature": sent,
    } = request.headers;
    if (sent !== signNotice(callbackSecret, String(id), String(time), body)) {
      response.writeHead(401).end();
      return;
    }
    (await chat.promise).notice(JSON.parse(body) as Notice);
    response.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(receiver, "listening");
  const { port } = receiver.address() as NodeNet.AddressInfo;

  const service = await startDispatchService(
    {
      ...settings,
      databasePath: NodePath.join(folder, "chat.db"),
      encryptionKey: await keptKey(NodePath.join(folder, "chat.key")),
      apiKey,
      callbackUrl: `http://127.0.0.1:${port}/`,
      callbackSecret,
      computerDomains: [],
      // With a domain, the web server on this machine passes on what comes in for it.
      hostname: "127.0.0.1",
    },
    onError,
  );

  const terminal = NodeReadline.createInterface({ input: process.stdin, output: process.stdout });
  const api = new ServiceApi(service.url, apiKey);
  const demo = new DemoChat(terminal, api, NodePath.join(folder, "files"));
  chat.resolve(demo);
  try {
    await demo.run();
  } finally {
    terminal.close();
    await service.close();
    receiver.close();
    receiver.closeAllConnections();
  }
}
