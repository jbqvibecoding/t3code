import { Hono } from "hono";
import { html } from "hono/html";

import type { Computers } from "./computers.ts";
import { readableCode } from "./connectCodes.ts";
import {
  accountBox,
  type AccountParties,
  framed,
  languageOf,
  type PageLanguage,
  pageHeaders,
} from "./pageFrame.ts";

type System = "mac" | "windows" | "linux";

/** The agent's program for computers. Without these its users can only type in their code. */
export interface ProgramAddresses {
  /** Of links that open it, such as `t3code`. */
  readonly scheme?: string | undefined;
  /** Where each system gets it. */
  readonly downloads: Readonly<Partial<Record<System, string | undefined>>>;
  /** Browsers do not tell these Macs from the others, whose program does not open on them. */
  readonly intelMacDownload?: string | undefined;
}

export interface LinkPagesOptions {
  readonly computers: Computers;
  /** What users call the agent. */
  readonly agentName: string;
  /** Where users reach the service. */
  readonly publicUrl: string;
  readonly program: ProgramAddresses;
}

const PATH = "/link";

const SYSTEM_NAMES: Readonly<Record<System, string>> = {
  mac: "Mac",
  windows: "Windows",
  linux: "Linux",
};

/** The system of the computer that a page is open on. A phone has none. */
function systemOf(userAgent = ""): System | undefined {
  if (/Mobi|Android|CrOS/i.test(userAgent)) return undefined;
  if (userAgent.includes("Windows")) return "windows";
  if (userAgent.includes("Macintosh")) return "mac";
  return userAgent.includes("Linux") ? "linux" : undefined;
}

/** The pages behind the link that the agent sends a user who wants to connect a computer. */
export function linkPages({ computers, agentName, publicUrl, program }: LinkPagesOptions): Hono {
  const app = new Hono().basePath(PATH);
  app.use(pageHeaders("'self'"));
  const address = `${publicUrl.replace(/^https:\/\//, "")}${PATH}`;
  const { scheme, downloads, intelMacDownload } = program;
  const systems = (["mac", "windows", "linux"] as const).filter((system) => downloads[system]);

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
    // The chat with the link is on the phone too, but the program is for the computer.
    const system = systemOf(context.req.header("user-agent"));
    const isElsewhere =
      system === undefined || (systems.length > 0 && downloads[system] === undefined);
    return context.html(
      linkPage(
        language,
        { agentName, accountName },
        {
          code: readableCode(code),
          address,
          appLink: scheme === undefined ? undefined : `${scheme}://agent-link?code=${code}`,
          download:
            system === undefined || downloads[system] === undefined
              ? undefined
              : {
                  system: SYSTEM_NAMES[system],
                  url: downloads[system],
                  intelUrl: system === "mac" ? intelMacDownload : undefined,
                },
          elsewhere: isElsewhere ? systems.map((system) => SYSTEM_NAMES[system]) : undefined,
        },
      ),
    );
  });
  return app;
}

interface LinkPage {
  readonly code: string;
  readonly address: string;
  readonly appLink: string | undefined;
  readonly download:
    | { readonly system: string; readonly url: string; readonly intelUrl: string | undefined }
    | undefined;
  /** The page is not open where the program has to run, which is on one of these if any is named. */
  readonly elsewhere: ReadonlyArray<string> | undefined;
}

function linkPage(
  language: PageLanguage,
  { agentName, accountName }: AccountParties,
  { code, address, appLink, download, elsewhere }: LinkPage,
) {
  const strong = (text: string) => html`<strong class="code">${text}</strong>`;
  const button = (href: string, label: string) => html`<a class="main" href="${href}">${label}</a>`;
  if (language === "zh") {
    const systems = elsewhere?.length ? `（${elsewhere.join(" 或 ")}）` : "";
    return framed(language, {
      title: `把电脑连接到“${agentName}”`,
      body: html`
        ${accountBox(language, accountName)}
        ${
          elsewhere !== undefined
            ? html`<p>
                在要连接的电脑${systems}上打开这个网址：${strong(address)}然后输入连接码：${strong(code)}
              </p>`
            : steps([
                download &&
                  html`下载并安装电脑程序。已经装好的，直接看下一步。
                    ${button(download.url, `下载 ${download.system} 版`)}
                    ${
                      download.intelUrl &&
                      html`<p class="hint">
                        “关于本机”里写着 Intel 的旧款 Mac，请<a href="${download.intelUrl}"
                          >下载这个版本</a
                        >。
                      </p>`
                    }
                    <p class="hint">
                      它是基于 T3 Code 源代码的非官方改版，与 T3 Tools, Inc.
                      没有关联，也不由它认可或维护。
                    </p>`,
                appLink === undefined
                  ? html`在电脑程序里输入连接码：${strong(code)}`
                  : html`打开电脑程序，再回到这里点“连接”。 ${button(appLink, "连接")}
                      <p class="hint">点了没反应？在电脑程序里输入连接码：</p>
                      ${strong(code)}`,
              ])
        }
        <p>连接后，它：</p>
        <ul>
          <li>可以在这台电脑上派任务、追加说明、停止任务，只限它自己派的。</li>
          <li>没有你的批准，不能改动电脑上的任何东西，也不能替你批准。</li>
          <li>看不到你自己在电脑程序里的对话和设置。</li>
        </ul>
      `,
      hint:
        elsewhere !== undefined
          ? "连接码只能用一次，24 小时内有效。"
          : `连接码只能用一次，24 小时内有效。要连接的是另一台电脑？在那台电脑上打开 ${address}，输入上面的码。`,
    });
  }
  const systems = elsewhere?.length ? ` (${elsewhere.join(" or ")})` : "";
  return framed(language, {
    title: `Connect your computer to ${agentName}`,
    body: html`
      ${accountBox(language, accountName)}
      ${
        elsewhere !== undefined
          ? html`<p>
              On the computer to connect${systems}, open${strong(address)}and enter this
              code:${strong(code)}
            </p>`
          : steps([
              download &&
                html`Download and install the program. Skip this if you have it already.
                  ${button(download.url, `Download for ${download.system}`)}
                  ${
                    download.intelUrl &&
                    html`<p class="hint">
                      An older Mac, with Intel in About This Mac?
                      <a href="${download.intelUrl}">Download this one</a>.
                    </p>`
                  }
                  <p class="hint">
                    An unofficial fork based on the T3 Code source code. Not affiliated with,
                    endorsed by, or maintained by T3 Tools, Inc.
                  </p>`,
              appLink === undefined
                ? html`Enter this code in the program on your computer:${strong(code)}`
                : html`Open the program, then come back here and click Connect.
                    ${button(appLink, "Connect")}
                    <p class="hint">Nothing happens? Enter this code in the program:</p>
                    ${strong(code)}`,
            ])
      }
      <p>Once connected, ${agentName}:</p>
      <ul>
        <li>can start tasks on this computer, add to them and stop them, but only its own.</li>
        <li>
          cannot change anything on this computer without your approval, and cannot approve anything
          itself.
        </li>
        <li>does not see your own conversations and settings in the program.</li>
      </ul>
    `,
    hint:
      elsewhere !== undefined
        ? "The code works once, within 24 hours."
        : `The code works once, within 24 hours. Connecting another computer? Open ${address} there and enter the code above.`,
  });
}

/** Numbered, unless there is only one. */
function steps(contents: ReadonlyArray<ReturnType<typeof html> | undefined>) {
  const given = contents.filter((content) => content !== undefined);
  if (given.length === 1) return html`<div class="steps">${given[0]}</div>`;
  return html`<ol class="steps">
    ${given.map((content) => html`<li>${content}</li>`)}
  </ol>`;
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
