import { html } from "hono/html";

export type PageLanguage = "zh" | "en";

/** Why a sign-in did not work, as far as its user can do something about it. */
export type SignInTrouble = "unreachable" | "wrong_access" | "denied" | "unfinished";

export interface SignInParties {
  /** What users call the agent. */
  readonly agentName: string;
  /** Whose account the computer joins. */
  readonly accountName: string;
}

interface Page {
  readonly title: string;
  readonly body: unknown;
  /** The label of the button that starts a sign-in. */
  readonly start?: { readonly label: string; readonly isMain: boolean };
  readonly hint?: string;
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0 auto; max-width: 30rem; padding: 2.5rem 1.25rem; font: 1rem/1.6 system-ui, sans-serif; }
  h1 { font-size: 1.5rem; line-height: 1.3; }
  .account { margin: 1.5rem 0; padding: .75rem 1rem; border: 1px solid; border-radius: .5rem; }
  .account strong { display: block; font-size: 1.125rem; overflow-wrap: anywhere; }
  ul { padding-left: 1.25rem; }
  li { margin: .5rem 0; }
  button { width: 100%; min-height: 3rem; margin-top: 1rem; border: 1px solid; border-radius: .5rem; font: inherit; cursor: pointer; }
  button.main { border: 0; background: CanvasText; color: Canvas; font-weight: 600; }
  .hint { font-size: .875rem; opacity: .7; }
`;

const render = (language: PageLanguage, { title, body, start, hint }: Page, action: string) =>
  html`<!doctype html>
    <html lang="${language}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        <style>
          ${STYLE}
        </style>
      </head>
      <body>
        <h1>${title}</h1>
        ${body}
        ${
          start === undefined
            ? ""
            : html`<form method="post" action="${action}">
                <button class="${start.isMain ? "main" : ""}">${start.label}</button>
              </form>`
        }
        ${hint === undefined ? "" : html`<p class="hint">${hint}</p>`}
      </body>
    </html>`;

/**
 * Says what connecting means before T3 Code asks, because its page cannot know this agent. T3 Code
 * is in English until its user changes that, so every language names its English labels.
 */
export function connectPage(
  language: PageLanguage,
  { agentName, accountName }: SignInParties,
  action: string,
) {
  const zh: Page = {
    title: `把电脑连接到“${agentName}”`,
    body: html`
      <p>连接后，在聊天里就能给这台电脑上 T3 Code 里的 agent 派活。</p>
      <div class="account">
        连接到这个账号
        <strong>${accountName}</strong>
        <span class="hint">不是你的账号就不要继续。</span>
      </div>
      <p>连接后，它：</p>
      <ul>
        <li>可以派任务、追加说明、停止任务。</li>
        <li>能看到你在 T3 Code 里的全部对话，不只是它派的。</li>
        <li>不能替你批准。agent 要执行命令或改文件时，只有你能在 T3 Code 里批准。</li>
      </ul>
      <p>
        下一步会打开 T3 Code 的授权页。在“What it may do”下面选
        <strong>Supervised</strong>（中文界面是“需审批”），再点 Approve。选别的都连不上。
      </p>
    `,
    start: { label: "去 T3 Code 授权", isMain: true },
    hint: "如果这个页面是在聊天软件里打开的，请先改用系统浏览器打开。",
  };
  const en: Page = {
    title: `Connect your computer to ${agentName}`,
    body: html`
      <p>Then you can hand work to the agents in T3 Code on this computer from your chat.</p>
      <div class="account">
        Connects to this account
        <strong>${accountName}</strong>
        <span class="hint">Stop here if it is not yours.</span>
      </div>
      <p>Once connected, ${agentName}:</p>
      <ul>
        <li>can start tasks, add to them and stop them.</li>
        <li>can read every conversation in your T3 Code, not only the ones it started.</li>
        <li>
          cannot approve anything. When an agent wants to run a command or change a file, only you
          can allow it, in T3 Code.
        </li>
      </ul>
      <p>
        T3 Code asks for your approval next. Under “What it may do”, pick
        <strong>Supervised</strong>. Nothing else will connect.
      </p>
    `,
    start: { label: "Continue to T3 Code", isMain: true },
    hint: "If a chat app opened this page, open it in your normal browser first.",
  };
  return render(language, language === "zh" ? zh : en, action);
}

export function connectedPage(
  language: PageLanguage,
  { agentName, accountName }: SignInParties,
  signInEndsAt: string | undefined,
  action: string,
) {
  const until =
    signInEndsAt === undefined
      ? undefined
      : new Intl.DateTimeFormat(language, { dateStyle: "long" }).format(new Date(signInEndsAt));
  const zh: Page = {
    title: "已连接",
    body: html`
      <p>电脑已连接到“${agentName}”（账号：${accountName}）。可以关掉这个页面，回到聊天。</p>
      ${until === undefined ? "" : html`<p>授权到 ${until}为止，快到期时会在聊天里提醒你。</p>`}
    `,
    start: { label: "重新授权", isMain: false },
  };
  const en: Page = {
    title: "Connected",
    body: html`
      <p>
        Your computer is connected to ${agentName} (account: ${accountName}). You can close this
        page and go back to the chat.
      </p>
      ${
        until === undefined
          ? ""
          : html`<p>This lasts until ${until}. You get a reminder in the chat before then.</p>`
      }
    `,
    start: { label: "Sign in again", isMain: false },
  };
  return render(language, language === "zh" ? zh : en, action);
}

const TROUBLES: Readonly<
  Record<SignInTrouble, Record<PageLanguage, readonly [title: string, text: string, start: string]>>
> = {
  unreachable: {
    zh: [
      "连不上你的电脑",
      "请确认电脑开着、没有睡眠，T3 Code 正在运行，并且在 Settings → Sharing & access（设置 → 共享与访问）里打开了 T3 Connect，然后重试。",
      "重试",
    ],
    en: [
      "Your computer cannot be reached",
      "Check that it is on and awake, that T3 Code is running, and that T3 Connect is on under Settings → Sharing & access. Then try again.",
      "Try again",
    ],
  },
  wrong_access: {
    zh: [
      "要选 Supervised",
      "刚才选的是别的权限，所以那次授权已经作废。请再来一次，在“What it may do”下面选 Supervised（中文界面是“需审批”）。",
      "重新授权",
    ],
    en: [
      "Pick Supervised",
      "You approved a different level, so that sign-in was cancelled. Try again, and pick Supervised under “What it may do”.",
      "Try again",
    ],
  },
  denied: {
    zh: ["没有连接", "你在 T3 Code 里拒绝了授权。改主意的话，可以重新开始。", "重新开始"],
    en: [
      "Not connected",
      "You denied access in T3 Code. You can start again if you change your mind.",
      "Start again",
    ],
  },
  unfinished: {
    zh: [
      "授权没有完成",
      "可能是停留太久，或者中途换了浏览器。请就在这个浏览器里重新开始。",
      "重新开始",
    ],
    en: [
      "That sign-in did not finish",
      "It may have taken too long, or moved to another browser. Start again in this browser.",
      "Start again",
    ],
  },
};

export function troublePage(language: PageLanguage, trouble: SignInTrouble, action: string) {
  const [title, text, label] = TROUBLES[trouble][language];
  return render(
    language,
    { title, body: html`<p>${text}</p>`, start: { label, isMain: true } },
    action,
  );
}

export function deadLinkPage(language: PageLanguage, agentName: string) {
  const [title, text] =
    language === "zh"
      ? ["链接已失效", `请回到聊天，让“${agentName}”重新发一个。`]
      : ["This link no longer works", `Go back to the chat and ask ${agentName} for a new one.`];
  return render(language, { title, body: html`<p>${text}</p>` }, "");
}
