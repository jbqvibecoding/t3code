#!/usr/bin/env node
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadlinePromises from "node:readline/promises";
import * as NodeUtil from "node:util";

import {
  type Answers,
  HostConnection,
  type ModelChoice,
  type Question,
  type RuntimeMode,
} from "./hostConnection.ts";
import { beginSignIn, completeSignIn, SignInFailedError } from "./hostOAuth.ts";
import { FileStore, type Task, type WaitingOn } from "./taskStore.ts";
import { type HostContact, type TaskNotice, TaskTracker } from "./taskTracker.ts";

const USAGE = `Usage:
  run    --host <MCP URL> [options] "<task>"  Start a task on a T3 Code host and follow it.
  watch  --host <MCP URL>                     Follow the tasks an earlier run left unfinished.
  agents --host <MCP URL>                     List the agents and models the host can use.

Options for run:
  --mode <mode>               approval-required (default), auto-accept-edits, auto or full-access
  --model <agent>/<model>     As agents lists them. Default: the host's own choice.
  --project <projectId>       Work in a T3 Code project. Default: a new empty folder.
  --title <title>             Default: the start of the task.

  --state <file>              Keeps the sign-in and the tasks. Default: ~/.t3-host-gateway.json
`;

const MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    host: { type: "string" },
    state: { type: "string", default: NodePath.join(NodeOS.homedir(), ".t3-host-gateway.json") },
    mode: { type: "string", default: "approval-required" },
    model: { type: "string" },
    project: { type: "string" },
    title: { type: "string" },
  },
});

const print = (text: string) => process.stdout.write(`${text}\n`);

function usageError(problem: string): never {
  process.stderr.write(`${problem}\n\n${USAGE}`);
  process.exit(2);
}

function modelChoice(value: string): ModelChoice {
  const slash = value.indexOf("/");
  if (slash < 1) usageError("--model takes <agent>/<model>, as `agents` lists them.");
  return { instanceId: value.slice(0, slash), model: value.slice(slash + 1) };
}

/** Signs in through this machine's browser, which the Host sends back to a loopback page. */
async function signIn(host: string, credentials: FileStore): Promise<void> {
  const callback = Promise.withResolvers<string>();
  const server = NodeHttp.createServer((request, response) => {
    if (!request.url?.startsWith("/callback")) {
      response.writeHead(404).end();
      return;
    }
    response.end("Done. You can close this page and go back to the terminal.");
    callback.resolve(request.url);
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  try {
    const page = await beginSignIn({
      host,
      credentials,
      redirectUrl: `${origin}/callback`,
      clientName: "Host gateway",
    });
    print(`Sign in to the host. Open this page in a browser on this computer:\n\n  ${page}\n`);
    print('Under "What it may do", pick Supervised, or higher for a --mode above it.\n');
    const callbackUrl = new URL(await callback.promise, origin);
    await completeSignIn({ host, credentials, callbackUrl });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function ask(questions: ReadonlyArray<Question>): Promise<Answers> {
  const terminal = NodeReadlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const answers: Record<string, string | ReadonlyArray<string>> = {};
  try {
    for (const { id, question, options, multiSelect } of questions) {
      print(`\nThe agent asks: ${question}`);
      options.forEach(({ label, description }, index) =>
        print(`  ${index + 1}. ${label}${description === label ? "" : ` - ${description}`}`),
      );
      const typed = await terminal.question(
        multiSelect
          ? "Numbers separated by commas, or your own words: "
          : "A number, or your own words: ",
      );
      const picked = typed.split(",").map((part) => options[Number(part.trim()) - 1]?.label);
      const labels = picked.filter((label) => label !== undefined);
      answers[id] =
        labels.length < picked.length ? typed : multiSelect ? labels : (labels[0] ?? typed);
    }
  } finally {
    terminal.close();
  }
  return answers;
}

const [command, message, ...rest] = positionals;
if (command !== "run" && command !== "watch" && command !== "agents") {
  usageError("Say what to do: run, watch or agents.");
}
if (values.host === undefined) usageError("--host is missing.");
if (command === "run" && (message === undefined || rest.length > 0)) {
  usageError("Give the task as one quoted argument.");
}
const mode = MODES.find((candidate) => candidate === values.mode);
if (mode === undefined) usageError(`--mode must be one of: ${MODES.join(", ")}.`);
const model = values.model === undefined ? undefined : modelChoice(values.model);

const store = new FileStore(values.state);
const connection = new HostConnection({
  host: values.host,
  credentials: store,
  clientName: "Host gateway",
});

const finished = new Map<string, PromiseWithResolvers<Task>>();
const finishOf = (taskId: string): PromiseWithResolvers<Task> => {
  const known = finished.get(taskId) ?? Promise.withResolvers<Task>();
  finished.set(taskId, known);
  return known;
};

async function answer(task: Task, requestId: string, questions: ReadonlyArray<Question>) {
  try {
    await tracker.answer(task.id, requestId, await ask(questions));
  } catch (error) {
    print(`The answer did not reach the agent: ${String(error)}`);
  }
}

const shown = new Set<string>();
const introduced = Promise.withResolvers<void>();
/** Two questions at once would read the same keyboard, and other output would split a prompt. */
let asking: Promise<void> = introduced.promise;
function show(task: Task, waitingOn: WaitingOn): void {
  if (shown.has(waitingOn.key)) return;
  shown.add(waitingOn.key);
  if (waitingOn.kind === "answer") {
    asking = asking.then(() => answer(task, waitingOn.key, waitingOn.questions));
    return;
  }
  print(`\nThe agent asks for permission:\n\n  ${waitingOn.request}\n`);
  print(`Only you can approve it, in T3 Code: ${task.link ?? task.title}`);
}

const notify = async (notice: TaskNotice) => {
  const { task } = notice;
  if (notice.kind === "waiting") return show(task, notice.waitingOn);
  print(`\n[${task.status}] ${task.title}${task.problem === undefined ? "" : `: ${task.problem}`}`);
  if (task.reply !== undefined) print(`\n${task.reply}`);
  finishOf(task.id).resolve(task);
};

async function signInAndOpen(): Promise<void> {
  try {
    await signIn(connection.host, store);
  } catch (error) {
    const reason = error instanceof SignInFailedError ? error.message : String(error);
    process.stderr.write(`The sign-in failed: ${reason}\n`);
    process.exit(1);
  }
  await tracker.open();
}

let following: ReadonlyArray<Task> | undefined;
function onContact(contact: HostContact): void {
  if (contact === "connected") print(`Connected to ${connection.host}`);
  if (contact === "lost") print("Lost the host. Its agents may still be working; retrying.");
  // A sign-in lasts 30 days and can be revoked, so it can also end under a task.
  if (contact === "sign_in_required" && following !== undefined) void signInAndOpen();
}

const tracker = new TaskTracker({
  connection,
  tasks: store,
  notify,
  onContact,
  onError: (error) => process.stderr.write(`${String(error)}\n`),
});

await tracker.open();
if (tracker.contact === "sign_in_required") await signInAndOpen();
if (tracker.contact !== "connected") {
  await tracker.close();
  process.stderr.write(`Could not connect to ${connection.host}.\n`);
  process.exit(1);
}

if (command === "agents") {
  for (const { instanceId, name, models, problems } of await connection.agents()) {
    if (problems.length > 0) print(`\n${name}: ${problems.join(" ")}`);
    else print([`\n${name}`, ...models.map((id) => `  ${instanceId}/${id}`)].join("\n"));
  }
  await tracker.close();
  process.exit(0);
}

if (command === "run" && message !== undefined) {
  const [firstLine = message] = message.trim().split("\n");
  const task = await tracker.start({
    title: values.title ?? firstLine.slice(0, 80),
    message,
    runtimeMode: mode,
    ...(model === undefined ? {} : { model }),
    ...(values.project === undefined ? {} : { projectId: values.project }),
  });
  if (task.status === "launching") print("The host is not ready for the task yet; retrying.");
  else print(`Started: ${task.link ?? task.title}`);
  print("Ctrl-C leaves it running on the host. `watch` picks it up again.");
  following = [task];
} else {
  const unfinished = new Set(["launching", "running", "waiting_approval", "waiting_answer"]);
  following = (await store.listTasks(connection.host)).filter((task) =>
    unfinished.has(task.status),
  );
  print(`Following ${following.length} unfinished task(s).`);
  // An earlier run already told these, so no notice comes for them.
  for (const task of following) for (const waitingOn of task.waitingOn) show(task, waitingOn);
}
introduced.resolve();
const results = await Promise.all(following.map((task) => finishOf(task.id).promise));
await tracker.close();
process.exit(results.every((task) => task.status === "completed") ? 0 : 1);
