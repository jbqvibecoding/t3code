import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { html } from "hono/html";

import { PHONE_DECISIONS } from "../phoneApi.ts";
import { bodyUpTo } from "./bodyLimit.ts";
import { typedCode } from "./connectCodes.ts";
import { filePage } from "./filePage.ts";
import { LinkCallError } from "./linkCalls.ts";
import type { LinkPagesOptions } from "./linkPages.ts";
import { framed, languageOf, type PageLanguage, pageHeaders } from "./pageFrame.ts";
import type { PhoneLine } from "./phoneLine.ts";
import { deadLinkPage } from "./signInPages.ts";
import { sendFile } from "./taskFiles.ts";
import { taskPage, unstartedPage, VALUE_PREFIX } from "./taskPage.ts";

export interface PhonePagesOptions extends LinkPagesOptions {
  readonly onError: (error: unknown) => void;
}

type PhoneEnv = { Variables: { line: PhoneLine } };

/** Each computer's pages have one of their own. */
const COOKIE = "phone";
/** As long as the computer takes it. */
const COOKIE_SECONDS = 180 * 24 * 60 * 60;
const MAX_FORM_BYTES = 64 * 1024;

const tokenOf = (context: Context) => {
  const token = getCookie(context, COOKIE);
  // Nothing else goes into a header.
  return token !== undefined && /^[\w.~+/=-]{1,4000}$/.test(token) ? token : undefined;
};

const formOf = async (context: Context) => new URLSearchParams(await context.req.text());

/**
 * Where a phone approves what a task asks for. It is paired with the computer and not with this
 * service, so the computer decides what a phone gets to see here and checks each of its answers.
 */
export function phonePages(options: PhonePagesOptions) {
  const { computers, agentName, publicUrl, onError } = options;
  const app = new Hono<PhoneEnv>().basePath("/computers/:computerId");
  const home = (context: Context) => `/computers/${context.req.param("computerId")}`;
  const pageOf = (context: Context, taskId: string) =>
    `${home(context)}/tasks/${encodeURIComponent(taskId)}`;
  const taskOf = (context: Context) => {
    const { computerId = "", taskId = "" } = context.req.param();
    const found = computers.phoneTask(computerId, taskId);
    if (found === undefined) throw new LinkCallError("unknown");
    return found;
  };
  /** Its path is in the query, where nothing on the way takes `..` or a second `/` out of it. */
  const openFile = async (context: Context<PhoneEnv>) => {
    const { threadId = "" } = taskOf(context).task;
    const path = context.req.query("path") ?? "";
    const file = await context
      .get("line")
      .file(threadId, path, context.req.raw.signal)
      .catch((error: unknown) => {
        if (error instanceof LinkCallError && error.trouble === "unknown") return undefined;
        throw error;
      });
    return { path, file };
  };
  const deadLink = (context: Context) =>
    context.html(deadLinkPage(languageOf(context), agentName), 404);
  const askToPair = (context: Context, pairing: Pairing, status: 200 | 401 | 404) =>
    context.html(pairPage(languageOf(context), `${home(context)}/phones`, pairing), status);

  app.use(
    pageHeaders("'self'"),
    csrf({ origin: new URL(publicUrl).origin }),
    bodyUpTo(MAX_FORM_BYTES),
    async (context, next) => {
      const line = computers.phoneLine(context.req.param("computerId") ?? "", {
        token: tokenOf(context),
        userAgent: context.req.header("user-agent"),
      });
      if (line === undefined) return deadLink(context);
      context.set("line", line);
      await next();
    },
  );
  app.onError((error, context) => {
    if (!(error instanceof LinkCallError)) throw error;
    const taskId = context.req.param("taskId");
    const back = taskId === undefined ? `${home(context)}/phones` : pageOf(context, taskId);
    if (error.trouble === "unreachable") {
      onError(error);
      return context.html(unreachablePage(languageOf(context), back), 503);
    }
    if (error.trouble === "not_paired") {
      deleteCookie(context, COOKIE, { path: home(context) });
      return askToPair(context, { taskId }, 401);
    }
    return error.trouble === "unknown"
      ? deadLink(context)
      : context.redirect(`${back}?missed=1`, 303);
  });

  // Uses no code up, because chat apps open links to preview them.
  app.get("/phones", (context) => askToPair(context, { code: context.req.query("code") }, 200));
  app.get("/phones/done", (context) => context.html(pairedPage(languageOf(context))));
  app.post("/phones", async (context) => {
    const form = await formOf(context);
    const taskId = form.get("task") ?? undefined;
    let token: string;
    try {
      token = await context.get("line").pair(typedCode(form.get("code") ?? ""));
    } catch (error) {
      const isWrong = error instanceof LinkCallError && error.trouble !== "unreachable";
      if (isWrong) return askToPair(context, { taskId, isWrong }, 404);
      throw error;
    }
    setCookie(context, COOKIE, token, {
      path: home(context),
      httpOnly: true,
      sameSite: "Lax",
      secure: publicUrl.startsWith("https:"),
      maxAge: COOKIE_SECONDS,
    });
    const next = taskId === undefined ? `${home(context)}/phones/done` : pageOf(context, taskId);
    return context.redirect(next, 303);
  });

  app.get("/tasks/:taskId", async (context) => {
    const { computer, task } = taskOf(context);
    const language = languageOf(context);
    // Without a thread the computer has nothing to check the phone for, so this gives nothing away.
    if (task.threadId === undefined) return context.html(unstartedPage(language));
    const waiting = await context.get("line").waiting(task.threadId);
    return context.html(
      taskPage(language, {
        task,
        computer,
        waiting,
        path: pageOf(context, task.id),
        wasMissed: context.req.query("missed") !== undefined,
      }),
    );
  });
  app.get("/tasks/:taskId/file", async (context) => {
    const { path, file } = await openFile(context);
    const taskUrl = pageOf(context, context.req.param("taskId"));
    const page = { path, file, taskUrl, downloadUrl: `${taskUrl}/file/download` };
    const status = file === undefined ? 404 : 200;
    return context.html(await filePage(languageOf(context), page), status);
  });
  app.get("/tasks/:taskId/file/download", async (context) => {
    const { path, file } = await openFile(context);
    return file === undefined ? deadLink(context) : sendFile(context, path, file);
  });
  app.post("/tasks/:taskId/approvals", async (context) => {
    const { task } = taskOf(context);
    const form = await formOf(context);
    const decision = PHONE_DECISIONS.find((known) => known === form.get("decision"));
    if (decision === undefined) throw new LinkCallError("not_taken");
    const line = context.get("line");
    await line.decide(task.threadId ?? "", form.get("request") ?? "", decision);
    return context.redirect(pageOf(context, task.id), 303);
  });
  app.post("/tasks/:taskId/secrets", async (context) => {
    const { task } = taskOf(context);
    const form = await formOf(context);
    const values = [...form]
      .filter(([name]) => name.startsWith(VALUE_PREFIX))
      .map(([name, value]) => [name.slice(VALUE_PREFIX.length), value]);
    const line = context.get("line");
    await line.giveSecret(
      task.threadId ?? "",
      form.get("request") ?? "",
      form.has("decline") ? null : Object.fromEntries(values),
    );
    return context.redirect(pageOf(context, task.id), 303);
  });
  return app;
}

interface Pairing {
  /** From the picture on the computer's screen. Typed when there is none. */
  readonly code?: string | undefined;
  /** What to show next. */
  readonly taskId?: string | undefined;
  readonly isWrong?: boolean;
}

/** Says nothing about the computer or the task, because anyone can get here. */
function pairPage(language: PageLanguage, action: string, { code, taskId, isWrong }: Pairing) {
  const zh = {
    title: "配对这部手机",
    text: "配对后，这部手机就能批准电脑上的任务。只配对你自己的手机。",
    scan: "先在电脑程序的设置里点“添加手机”，再用这部手机扫屏幕上的二维码。",
    label: "也可以在这里输入二维码下面的码",
    wrong: "这个码不对，或者已经用过、过期了。请在电脑上换一个新的。",
    pair: "配对",
    hint: "平时在哪个软件里点开链接，就用哪个软件扫码。聊天软件自带的浏览器和手机浏览器要分别配对。",
  };
  const en: typeof zh = {
    title: "Pair this phone",
    text: "It can then approve what tasks on your computer ask for. Only pair a phone of your own.",
    scan: "In the settings of the program on your computer, choose “Add a phone”. Then scan the code on its screen with this phone.",
    label: "Or enter the letters below that code here",
    wrong: "That code is wrong, used already or too old. Get a new one on the computer.",
    pair: "Pair",
    hint: "Scan it with the app you open links in. A chat app's own browser and the phone's browser have to be paired separately.",
  };
  const words = language === "zh" ? zh : en;
  const field =
    code === undefined || isWrong
      ? html`
          <p>${words.scan}</p>
          <label for="code">${words.label}</label>
          <input
            id="code"
            name="code"
            placeholder="XXXX-XXXX-XXXX"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            required
          />
        `
      : html`<input type="hidden" name="code" value="${code}" />`;
  return framed(language, {
    title: words.title,
    body: html`
      <p>${words.text}</p>
      ${isWrong ? html`<p role="alert">${words.wrong}</p>` : ""}
      <form method="post" action="${action}">
        ${taskId === undefined ? "" : html`<input type="hidden" name="task" value="${taskId}" />`}
        ${field}
        <button class="main">${words.pair}</button>
      </form>
    `,
    hint: words.hint,
  });
}

function pairedPage(language: PageLanguage) {
  const [title, text] =
    language === "zh"
      ? [
          "配对好了",
          "以后需要你批准时，聊天里会收到链接，用这部手机点开就行。现在可以关掉这个页面。",
        ]
      : [
          "Paired",
          "When something needs your approval, you get a link in the chat. Open it on this phone. You can close this page now.",
        ];
  return framed(language, { title, body: html`<p>${text}</p>` });
}

function unreachablePage(language: PageLanguage, back: string) {
  const [title, text, again] =
    language === "zh"
      ? [
          "电脑现在连不上",
          "请确认它开着、没有睡眠、能上网，再试一次。如果你刚点过按钮，连上后看看有没有生效。",
          "重试",
        ]
      : [
          "Your computer cannot be reached",
          "Check that it is on, awake and online, then try again. If you just pressed a button, check then whether it took effect.",
          "Try again",
        ];
  return framed(language, {
    title,
    body: html`<p>${text}</p>
      <form action="${back}"><button class="main">${again}</button></form>`,
  });
}
