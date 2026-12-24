import { Hono } from "hono";
import { html } from "hono/html";

import type { Computers } from "./computers.ts";
import {
  accountBox,
  type AccountParties,
  framed,
  languageOf,
  type PageLanguage,
  pageHeaders,
} from "./pageFrame.ts";

export interface LinkPagesOptions {
  readonly computers: Computers;
  /** What users call the agent. */
  readonly agentName: string;
  /** Where users reach the service. */
  readonly publicUrl: string;
}

const PATH = "/link";

/** A phone has the chat and with it the link, but the program runs on the computer. */
const isPhone = (userAgent = "") => /Mobi|Android/i.test(userAgent);

/** `XXXX-XXXX-XXXX`, to be read off one screen and typed at another. */
const readable = (code: string) => code.replaceAll(/(.{4})(?=.)/g, "$1-");

/** The pages behind the link that the agent sends a user who wants to connect a computer. */
export function linkPages({ computers, agentName, publicUrl }: LinkPagesOptions): Hono {
  const app = new Hono().basePath(PATH);
  app.use(pageHeaders("'self'"));
  const address = `${publicUrl.replace(/^https:\/\//, "")}${PATH}`;

  app.get("/", (context) => {
    const typed = context.req.query("code");
    const code = typed === undefined ? undefined : computers.usableCode(typed);
    if (code !== undefined) return context.redirect(`${PATH}/${code}`, 303);
    const isWrong = typed !== undefined;
    return context.html(codePage(languageOf(context), agentName, isWrong), isWrong ? 404 : 200);
  });

  app.get("/:code", (context) => {
    const language = languageOf(context);
    const code = context.req.param("code");
    const accountName = computers.accountOf(code);
    if (accountName === undefined) return context.html(deadCodePage(language, agentName), 404);
    const isElsewhere = isPhone(context.req.header("user-agent"));
    const page = { code: readable(code), address, isElsewhere };
    return context.html(linkPage(language, { agentName, accountName }, page));
  });
  return app;
}

function linkPage(
  language: PageLanguage,
  { agentName, accountName }: AccountParties,
  page: { readonly code: string; readonly address: string; readonly isElsewhere: boolean },
) {
  const { code, address, isElsewhere } = page;
  const strong = (text: string) => html`<strong class="code">${text}</strong>`;
  if (language === "zh") {
    return framed(language, {
      title: `把电脑连接到“${agentName}”`,
      body: html`
        ${accountBox(language, accountName)}
        ${
          isElsewhere
            ? html`<p>
                在要连接的电脑上打开这个网址：${strong(address)}然后输入连接码：${strong(code)}
              </p>`
            : html`<p>在电脑程序里输入连接码：${strong(code)}</p>`
        }
        <p>连接后，它：</p>
        <ul>
          <li>可以在这台电脑上派任务、追加说明、停止任务，只限它自己派的。</li>
          <li>每次要执行命令或改文件，都要先得到你的批准。它不能替你批准。</li>
          <li>看不到你自己在电脑程序里的对话和设置。</li>
        </ul>
      `,
      hint: isElsewhere
        ? "连接码只能用一次，24 小时内有效。"
        : `连接码只能用一次，24 小时内有效。要连接的是另一台电脑？在那台电脑上打开 ${address}，输入上面的码。`,
    });
  }
  return framed(language, {
    title: `Connect your computer to ${agentName}`,
    body: html`
      ${accountBox(language, accountName)}
      ${
        isElsewhere
          ? html`<p>
              On the computer to connect, open${strong(address)}and enter this code:${strong(code)}
            </p>`
          : html`<p>Enter this code in the program on your computer:${strong(code)}</p>`
      }
      <p>Once connected, ${agentName}:</p>
      <ul>
        <li>can start tasks on this computer, add to them and stop them, but only its own.</li>
        <li>
          needs your approval for every command and every file change. It cannot approve anything
          itself.
        </li>
        <li>does not see your own conversations and settings in the program.</li>
      </ul>
    `,
    hint: isElsewhere
      ? "The code works once, within 24 hours."
      : `The code works once, within 24 hours. Connecting another computer? Open ${address} there and enter the code above.`,
  });
}

function codePage(language: PageLanguage, agentName: string, isWrong: boolean) {
  const zh = {
    title: `把电脑连接到“${agentName}”`,
    label: "输入聊天里收到的连接码",
    wrong: "这个码不对，或者已经用过、过期了。",
    next: "继续",
  };
  const en = {
    title: `Connect your computer to ${agentName}`,
    label: "Enter the code you got in the chat",
    wrong: "That code is wrong, used already or too old.",
    next: "Continue",
  };
  const { title, label, wrong, next } = language === "zh" ? zh : en;
  return framed(language, {
    title,
    body: html`
      <form action="${PATH}">
        <label for="code">${label}</label>
        <input
          id="code"
          name="code"
          placeholder="XXXX-XXXX-XXXX"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          required
          autofocus
        />
        ${isWrong ? html`<p role="alert">${wrong}</p>` : ""}
        <button class="main">${next}</button>
      </form>
    `,
  });
}

function deadCodePage(language: PageLanguage, agentName: string) {
  const [title, text] =
    language === "zh"
      ? [
          "连接码已经用过或过期",
          `电脑程序里已经显示连接成功的话，就不用管这个页面。否则请回到聊天，让“${agentName}”重新发一个链接。`,
        ]
      : [
          "This code was used already or is too old",
          `If the program on your computer says that it is connected, there is nothing left to do. Otherwise go back to the chat and ask ${agentName} for a new link.`,
        ];
  return framed(language, { title, body: html`<p>${text}</p>` });
}
