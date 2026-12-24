import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStreamConsumers from "node:stream/consumers";

import type { Answers, ModelChoice, Question } from "./hostConnection.ts";
import type { ComputerView, TaskView } from "./service/computers.ts";
import { startDispatchService } from "./service/dispatchService.ts";
import { type Notice, signNotice } from "./service/noticeDelivery.ts";
import type { WaitingOn } from "./taskStore.ts";

const HELP = `
  粘贴 MCP URL          连接一台电脑
  直接打字              派一个新任务。agent 正在提问时，就是回答它
  /more <内容>          给最近的任务追加说明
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
  no_computer: "还没有连接电脑。先把 T3 Code 里的 MCP URL 粘贴进来。",
  turn_on_t3_connect:
    "这个地址只能在那台电脑上用。请在它的 T3 Code 里打开 T3 Connect，再复制一次。",
  not_t3_connect: "这不像 T3 Code 的 MCP URL。",
  computer_offline: "电脑没有响应。等它连上后再试一次。",
  sign_in_required: "电脑需要重新授权。",
};

type Call = <Result>(method: string, path: string, body?: object) => Promise<Result>;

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
  readonly #call: Call;
  readonly #asked: Array<AskedQuestions> = [];
  /** The keys of what the user was asked, and the ids of tasks they saw end. */
  readonly #shown = new Set<string>();
  #computer: ComputerView | undefined;
  #latestTaskId: string | undefined;
  #model: ModelChoice | undefined;

  constructor(terminal: NodeReadline.Interface, call: Call) {
    this.#terminal = terminal;
    this.#call = call;
  }

  async run(): Promise<void> {
    // Taken before anything is awaited: Node drops the lines that nobody reads yet.
    const lines = this.#terminal[Symbol.asyncIterator]();
    this.#say("示范聊天：这里代替你的 agent，用同样的接口派活。/help 看全部命令。");
    const { computers } = await this.#call<{ computers: Array<ComputerView> }>("GET", "/computers");
    this.#computer = computers.at(-1);
    if (this.#computer === undefined) {
      this.#say(
        "先连接一台电脑：在它的 T3 Code 里打开 Settings → Sharing & access，复制 MCP URL，粘贴到这里。",
      );
    } else if (this.#computer.status === "sign_in_required") {
      this.#say(
        `${this.#computer.name} 还没有授权。打开这个链接：\n  ${this.#computer.connectUrl}`,
      );
    } else {
      this.#say(`任务会派给 ${this.#computer.name}。`);
    }
    // An earlier chat already took these notices, so they do not come again.
    for (const task of (await this.#tasks()).toReversed()) {
      this.#latestTaskId = task.id;
      for (const waitingOn of task.waitingOn) this.#showWaiting(task, waitingOn);
    }
    this.#terminal.prompt();
    for await (const line of lines) {
      const text = line.trim();
      if (text === "/quit") return;
      if (text !== "") await this.#take(text).catch((error: Error) => this.#say(error.message));
      this.#terminal.prompt();
    }
  }

  /** What the service calls back with. */
  notice(notice: Notice): void {
    if (notice.type === "task.waiting") return this.#showWaiting(notice.task, notice.waitingOn);
    if (notice.type === "task.finished") return this.#showResult(notice.task);
    const { name, connectUrl, unfinishedTasks, signInEndsAt = "", agents = [] } = notice.computer;
    if (notice.type === "computer.connected") {
      const usable = agents.filter((agent) => agent.problems.length === 0);
      this.#computer = notice.computer;
      this.#say(`✓ 已连接 ${name}。`);
      this.#say(
        usable.length === 0
          ? "它还没有能用的 agent。先在它的 T3 Code 里登录一个，比如 Claude Code。/computers 看原因。"
          : `能用的 agent：${usable.map((agent) => agent.name).join("、")}\n直接输入要做的事就能派活。/computers 看有哪些模型。`,
      );
    } else if (notice.type === "computer.sign_in_required") {
      this.#say(`${name} 的授权失效了。打开这个链接重新授权：\n  ${connectUrl}`);
    } else if (notice.type === "computer.sign_in_ending") {
      const date = new Date(signInEndsAt).toLocaleDateString("zh");
      this.#say(`${name} 的授权 ${date} 到期。打开这个链接续上：\n  ${connectUrl}`);
    } else if (notice.type === "computer.offline") {
      this.#say(`${name} 掉线了，还有 ${unfinishedTasks} 个任务没做完。连上后会接着跟踪。`);
    } else {
      this.#say(`${name} 又连上了。`);
    }
  }

  #take(text: string): Promise<void> {
    const [command = "", ...words] = text.split(/\s+/);
    const rest = words.join(" ");
    if (/^https?:\/\//.test(text)) return this.#connect(text);
    if (command === "/more") return this.#followUp(text.slice(command.length).trim());
    if (command === "/stop") return this.#stop();
    if (command === "/tasks") return this.#listTasks();
    if (command === "/computers") return this.#listComputers();
    if (command === "/model") return this.#chooseModel(rest);
    if (command === "/disconnect") return this.#disconnect();
    if (command.startsWith("/")) {
      this.#say(HELP);
      return Promise.resolve();
    }
    return this.#asked.length > 0 ? this.#answer(text) : this.#start(text);
  }

  async #connect(url: string): Promise<void> {
    this.#computer = await this.#call<ComputerView>("POST", "/computers", {
      url,
      accountName: "你自己",
    });
    this.#say(`在这台电脑的浏览器里打开链接，授权连接：\n  ${this.#computer.connectUrl}`);
  }

  async #start(message: string): Promise<void> {
    const task = await this.#call<TaskView>("POST", "/tasks", {
      // With an id, asking again after a lost answer does not start it twice.
      id: NodeCrypto.randomUUID(),
      computerId: this.#computer?.id,
      message,
      model: this.#model,
    });
    this.#latestTaskId = task.id;
    if (task.status === "launching") {
      const { name, status } = task.computer;
      this.#say(
        status === "online"
          ? "记下了，马上开始。"
          : `记下了。${name} ${status === "offline" ? "连上" : "授权"}后就开始。`,
      );
    } else if (!this.#shown.has(task.id)) {
      this.#say(`已派给 ${task.computer.name}：${task.link ?? task.title}`);
    }
  }

  async #followUp(message: string): Promise<void> {
    const task = await this.#call<TaskView>("POST", `${this.#latest()}/messages`, {
      id: NodeCrypto.randomUUID(),
      message,
    });
    this.#say(`已追加到：${task.title}`);
  }

  async #stop(): Promise<void> {
    const { title, status } = await this.#call<TaskView>("POST", `${this.#latest()}/stop`);
    this.#say(`${title}：${status === "stopped" ? "已停止" : "正在停止"}`);
  }

  #latest(): string {
    if (this.#latestTaskId === undefined) throw new Error("还没有派过任务。");
    return `/tasks/${this.#latestTaskId}`;
  }

  async #tasks(): Promise<ReadonlyArray<TaskView>> {
    return (await this.#call<{ tasks: Array<TaskView> }>("GET", "/tasks")).tasks;
  }

  async #listTasks(): Promise<void> {
    const lines = (await this.#tasks()).map(
      ({ status, title }) => `  [${STATUS[status]}] ${title}`,
    );
    this.#say(lines.length === 0 ? "还没有派过任务。" : lines.join("\n"));
  }

  async #listComputers(): Promise<void> {
    const { computers } = await this.#call<{ computers: Array<ComputerView> }>("GET", "/computers");
    for (const { name, status, connectUrl, agents = [] } of computers) {
      if (status === "sign_in_required") this.#say(`${name}：需要授权 ${connectUrl}`);
      else this.#say(`${name}：${status === "online" ? "在线" : "不在线"}`);
      for (const { name: agent, instanceId, models, problems } of agents) {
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
    if (this.#computer === undefined) throw new Error("还没有连接电脑。");
    const { id, name } = this.#computer;
    const { signedOut } = await this.#call<{ signedOut: boolean }>("DELETE", `/computers/${id}`);
    this.#computer = undefined;
    this.#latestTaskId = undefined;
    this.#asked.length = 0;
    this.#say(
      signedOut
        ? `已断开 ${name}。`
        : `已断开 ${name}，但没能通知到它。请在它的 T3 Code 里打开 Settings → Sharing & access，撤销（Revoke）这个连接。`,
    );
  }

  #showWaiting(task: TaskView, waitingOn: WaitingOn): void {
    if (this.#shown.has(waitingOn.key)) return;
    this.#shown.add(waitingOn.key);
    if (waitingOn.kind !== "answer") {
      const isApproval = waitingOn.kind === "approval";
      this.#say(
        `${isApproval ? "agent 想执行" : "agent 要你填一个密钥"}：\n\n${indent(waitingOn.request)}\n`,
      );
      this.#say(`只有你能${isApproval ? "批准" : "填"}，打开：${task.link ?? task.title}`);
      return;
    }
    const { key, questions } = waitingOn;
    this.#asked.push({ task, key, questions, answers: {} });
    if (this.#asked.length === 1) this.#ask();
  }

  #showResult(task: TaskView): void {
    const { id, title, status, reply, problem } = task;
    this.#shown.add(id);
    const mark = status === "completed" ? "✓" : "✗";
    this.#say(
      `\n${mark} [${STATUS[status]}] ${title}${problem === undefined ? "" : `：${problem}`}`,
    );
    if (reply !== undefined) this.#say(`\n${indent(reply)}\n`);
    this.#dropQuestions(id);
  }

  /** It ended, or its user answered in T3 Code. */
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
    const answers: Answers = asked.answers;
    try {
      await this.#call("POST", `/tasks/${asked.task.id}/answers`, { key: asked.key, answers });
      this.#say("已回答，agent 接着做。");
    } finally {
      this.#ask();
    }
  }

  /** Keeps what the user is typing below what comes in. */
  #say(text: string): void {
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

/** Runs the service for the person at this terminal, and chats with them in the agent's place. */
export async function demoChat(folder: string, onError: (error: unknown) => void): Promise<void> {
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
      databasePath: NodePath.join(folder, "chat.db"),
      encryptionKey: await keptKey(NodePath.join(folder, "chat.key")),
      apiKey,
      callbackUrl: `http://127.0.0.1:${port}/`,
      callbackSecret,
      agentName: "示范聊天",
      // Whoever types an address here already runs programs on this machine.
      computerDomains: "any",
      hostname: "127.0.0.1",
      port: 0,
    },
    onError,
  );

  const call = async <Result>(method: string, path: string, body?: object): Promise<Result> => {
    const response = await fetch(`${service.url}/v1/users/me${path}`, {
      method,
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = (await response.json()) as Result & { error: { code: string; message: string } };
    if (response.ok) return result;
    throw new Error(PROBLEMS[result.error.code] ?? result.error.message);
  };

  const terminal = NodeReadline.createInterface({ input: process.stdin, output: process.stdout });
  const demo = new DemoChat(terminal, call);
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
