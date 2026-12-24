import { html } from "hono/html";

import type { TaskFiles } from "../fileApi.ts";
import type { PhoneApproval, PhoneSecretRequest, PhoneTask } from "../phoneApi.ts";
import type { Task } from "../taskStore.ts";
import { shownAsIs } from "./approvalText.ts";
import { shownSize } from "./filePage.ts";
import { framed, type PageLanguage } from "./pageFrame.ts";
import type { ComputerRecord } from "./serviceDatabase.ts";

/** The page opens itself again every few seconds, so it stays short. */
const MAX_SHOWN_FILES = 50;

/** Goes before a field's name in the form of a secret request, whose agent chose that name. */
export const VALUE_PREFIX = "value:";

export interface TaskPage {
  readonly task: Task;
  readonly computer: Pick<ComputerRecord, "name" | "accountName">;
  /** As the computer has it now. `task` can be some seconds behind. */
  readonly waiting: PhoneTask;
  readonly path: string;
  /** What the user chose last was settled before. */
  readonly wasMissed: boolean;
}

const ZH = {
  waiting: "等你处理",
  asks: "它有个问题要问你，请回到聊天里回答",
  running: "正在做，现在没有要你处理的",
  completed: "做完了，结果在聊天里",
  failed: "没做成，原因在聊天里",
  stopped: "已停止",
  unstarted: "任务还没开始",
  unstartedText: "电脑连上以后会自动开始。",
  message: "交给它的任务",
  missed: "刚才点的没有生效，那一条可能已经在别处处理过了。",
  kinds: {
    command: "想执行这条命令",
    tool: "想使用这个工具",
    web: "想上网查看",
    "file-change": "想修改文件",
    "file-read": "想读取文件",
    "mcp-elicitation": "想使用一个连接的应用",
  } as Readonly<Record<string, string>>,
  otherKind: "想做一件要你同意的事",
  app: "来自：",
  reason: "它给的理由：",
  noChange: "它没有说要写什么，这里看不到。",
  cut: "后面还有，太长了没有显示。",
  notWhole: "内容太长或者不完整，手机上看不到全部，所以只能拒绝。要批准，请到电脑上看完再点。",
  isGone: "问这件事的 agent 已经不在了，不用处理。",
  accept: "批准",
  decline: "拒绝",
  acceptForSession: "批准，这个任务里同类的都不再问",
  sessionHint: "“同类”可能包括以后的每一次。拿不准就点“批准”。",
  secret: "需要你填：",
  getItAt: "在这里拿到：",
  save: "保存到电脑",
  noSecret: "不给",
  secretHint: "上面的说明是电脑上的 agent 写的，认得这个用途再填。",
  keptOn: (computer: string, account: string, agentCanRead: boolean) =>
    `填的内容存在「${account}」的电脑 ${computer} 上，${agentCanRead ? "24 小时内这个任务的命令能读到" : "agent 看不到"}。它不出现在聊天里，经过服务器但不保存。`,
  files: "它做的文件",
  filesHint: "批准之前，可以先点开要用到的文件看看。",
  moreFiles: "还有别的文件，这里没有列出来。",
};
const EN: typeof ZH = {
  waiting: "Waiting for you",
  asks: "It has a question for you. Answer it in the chat",
  running: "At work. Nothing needs you right now",
  completed: "Done. The result is in the chat",
  failed: "Not done. The chat says why",
  stopped: "Stopped",
  unstarted: "This task has not started yet",
  unstartedText: "It starts by itself once the computer is connected.",
  message: "What it was asked to do",
  missed: "What you chose just now had no effect. It may have been settled elsewhere already.",
  kinds: {
    command: "Wants to run this command",
    tool: "Wants to use this tool",
    web: "Wants to look this up on the web",
    "file-change": "Wants to change files",
    "file-read": "Wants to read files",
    "mcp-elicitation": "Wants to use a connected app",
  },
  otherKind: "Wants to do something that needs your approval",
  app: "From: ",
  reason: "The reason it gives: ",
  noChange: "It did not say what it will write, so that is not shown here.",
  cut: "There is more of it, too long to show.",
  notWhole:
    "This is too long or incomplete to show here, so you can only decline it. To approve it, read all of it on the computer.",
  isGone: "The agent that asked this is gone, so there is nothing to decide.",
  accept: "Approve",
  decline: "Decline",
  acceptForSession: "Approve, and stop asking for this kind in this task",
  sessionHint: "“This kind” can cover every later one. When unsure, choose “Approve”.",
  secret: "Needs from you: ",
  getItAt: "Get it here: ",
  save: "Save on the computer",
  noSecret: "Do not give it",
  secretHint:
    "The agent on your computer wrote the words above, so only fill this in if you know what it is for.",
  keptOn: (computer, account, agentCanRead) =>
    `It is kept on ${computer}, the computer of “${account}”, where ${agentCanRead ? "this task's commands can read it for 24 hours" : "the agent cannot see it"}. It stays out of the chat, and passes through the server without being saved.`,
  files: "Files it made",
  filesHint: "Before you approve, you can open the ones it is about to use.",
  moreFiles: "There are more files, which are not listed here.",
};
const wordsIn = (language: PageLanguage) => (language === "zh" ? ZH : EN);

export function unstartedPage(language: PageLanguage) {
  const { unstarted, unstartedText } = wordsIn(language);
  return framed(language, { title: unstarted, body: html`<p>${unstartedText}</p>` });
}

export function taskPage(language: PageLanguage, page: TaskPage) {
  const { task, computer, waiting, path, wasMissed } = page;
  const words = wordsIn(language);
  const { status } = task;
  const isFinished = status === "completed" || status === "failed" || status === "stopped";
  const isWaiting = waiting.approvals.length + waiting.secrets.length > 0;
  const now = isWaiting
    ? words.waiting
    : isFinished
      ? words[status]
      : status === "waiting_answer"
        ? words.asks
        : words.running;
  return framed(language, {
    title: task.title,
    // Not while a form is on it, or it would take away what the user is typing or reading.
    next: isWaiting || isFinished ? undefined : path,
    body: html`
      <p><strong>${now}</strong> · ${computer.name}</p>
      ${wasMissed ? html`<p role="alert">${words.missed}</p>` : ""}
      <details>
        <summary>${words.message}</summary>
        <pre class="words">${shownAsIs(task.message)}</pre>
      </details>
      ${waiting.approvals.map((approval) => approvalCard(words, `${path}/approvals`, approval))}
      ${waiting.secrets.map((secret) => {
        const keptOn = words.keptOn(computer.name, computer.accountName, secret.agentCanRead);
        return secretCard(words, `${path}/secrets`, secret, keptOn);
      })}
      ${fileList(language, `${path}/file`, waiting.files, waiting.approvals.length > 0)}
    `,
  });
}

const changedLines = (change: string) =>
  change.split("\n").map((line) => {
    const text = shownAsIs(`${line}\n`);
    if (line.startsWith("+")) return html`<ins>${text}</ins>`;
    return line.startsWith("-") ? html`<del>${text}</del>` : text;
  });

function approvalCard(words: typeof ZH, action: string, approval: PhoneApproval) {
  const { id, kind, text, details, reason, app, isWhole, decisions } = approval;
  const isChange = kind === "file-change";
  return html`<section>
    <h2>${words.kinds[kind] ?? words.otherKind}</h2>
    ${app === undefined ? "" : html`<p>${words.app}${shownAsIs(app)}</p>`}
    <pre dir="ltr">${shownAsIs(text)}</pre>
    ${details.map(
      ({ name, text: detail, isCut }) => html`
        ${name === undefined ? "" : html`<p class="name">${shownAsIs(name)}</p>`}
        <pre dir="${isChange ? "ltr" : "auto"}">
${isChange ? changedLines(detail) : shownAsIs(detail)}</pre>
        ${isCut ? html`<p>${words.cut}</p>` : ""}
      `,
    )}
    ${isChange && isWhole && details.length === 0 ? html`<p>${words.noChange}</p>` : ""}
    ${reason === undefined ? "" : html`<p>${words.reason}${shownAsIs(reason)}</p>`}
    ${isWhole ? "" : html`<p>${words.notWhole}</p>`}
    ${decisions.length === 0 ? html`<p>${words.isGone}</p>` : ""}
    <form method="post" action="${action}">
      <input type="hidden" name="request" value="${id}" />
      ${(["accept", "decline", "acceptForSession"] as const)
        .filter((decision) => decisions.includes(decision))
        .map(
          (decision) =>
            html`<button
              name="decision"
              value="${decision}"
              class="${decision === "accept" ? "main" : ""}"
            >
              ${words[decision]}
            </button>`,
        )}
    </form>
    ${decisions.includes("acceptForSession") ? html`<p class="hint">${words.sessionHint}</p>` : ""}
  </section>`;
}

function fileList(
  language: PageLanguage,
  address: string,
  { files, isCut }: TaskFiles,
  isApproving: boolean,
) {
  if (files.length === 0) return "";
  const words = wordsIn(language);
  return html`<section>
    <h2>${words.files}</h2>
    <ul>
      ${files.slice(0, MAX_SHOWN_FILES).map(
        ({ path, size }) =>
          html`<li>
            <a href="${address}?path=${encodeURIComponent(path)}">${shownAsIs(path)}</a>
            <span class="hint">${shownSize(language, size)}</span>
          </li>`,
      )}
    </ul>
    ${isCut || files.length > MAX_SHOWN_FILES ? html`<p>${words.moreFiles}</p>` : ""}
    ${isApproving ? html`<p class="hint">${words.filesHint}</p>` : ""}
  </section>`;
}

function secretCard(
  words: typeof ZH,
  action: string,
  { id, label, reason, url, fields }: PhoneSecretRequest,
  keptOn: string,
) {
  return html`<section>
    <h2>${words.secret}${shownAsIs(label)}</h2>
    <pre class="words">${shownAsIs(reason)}</pre>
    ${
      url === undefined
        ? ""
        : html`<p>
            ${words.getItAt}<a href="${url}" target="_blank" rel="noopener noreferrer"
              >${new URL(url).host}</a
            >
          </p>`
    }
    <form method="post" action="${action}" autocomplete="off">
      <input type="hidden" name="request" value="${id}" />
      ${fields.map(
        ({ name, label: fieldLabel, placeholder, isSecret }, index) => html`
          <label for="${id}-${index}">${shownAsIs(fieldLabel)}</label>
          <input
            id="${id}-${index}"
            name="${VALUE_PREFIX}${name}"
            type="${isSecret ? "password" : "text"}"
            placeholder="${placeholder ?? ""}"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            required
          />
        `,
      )}
      <button class="main">${words.save}</button>
    </form>
    <form method="post" action="${action}">
      <input type="hidden" name="request" value="${id}" />
      <button name="decline" value="1">${words.noSecret}</button>
    </form>
    <p class="hint">${words.secretHint}</p>
    <p class="hint">${keptOn}</p>
  </section>`;
}
