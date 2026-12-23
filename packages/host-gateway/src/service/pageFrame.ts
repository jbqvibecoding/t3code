import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { html } from "hono/html";

export type PageLanguage = "zh" | "en";

export const languageOf = (context: Context): PageLanguage =>
  context.req.header("accept-language")?.toLowerCase().startsWith("zh") ? "zh" : "en";

/** Who a computer gets connected to, as its user has to see before it happens. */
export interface AccountParties {
  /** What users call the agent. */
  readonly agentName: string;
  /** Whose account the computer joins. */
  readonly accountName: string;
}

export interface Page {
  readonly title: string;
  readonly body: unknown;
  readonly hint?: string;
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0 auto; max-width: 30rem; padding: 2.5rem 1.25rem; font: 1rem/1.6 system-ui, sans-serif; }
  h1 { font-size: 1.5rem; line-height: 1.3; }
  .account { margin: 1.5rem 0; padding: .75rem 1rem; border: 1px solid; border-radius: .5rem; }
  .account strong { display: block; font-size: 1.125rem; overflow-wrap: anywhere; }
  .code { display: block; margin: .25rem 0 1rem; font: 600 1.375rem/1.4 ui-monospace, monospace; overflow-wrap: anywhere; }
  ul, ol { padding-left: 1.25rem; }
  li { margin: .5rem 0; }
  input { box-sizing: border-box; width: 100%; min-height: 3rem; padding: 0 .75rem; border: 1px solid; border-radius: .5rem; background: none; color: inherit; font: 600 1.125rem ui-monospace, monospace; }
  button { width: 100%; min-height: 3rem; margin-top: 1rem; border: 1px solid; border-radius: .5rem; font: inherit; cursor: pointer; }
  button.main { border: 0; background: CanvasText; color: Canvas; font-weight: 600; }
  .hint { font-size: .875rem; opacity: .7; }
`;

/** Every page has to work without scripts, which `pageHeaders` forbids. */
export const framed = (language: PageLanguage, { title, body, hint }: Page) =>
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
        ${body} ${hint === undefined ? "" : html`<p class="hint">${hint}</p>`}
      </body>
    </html>`;

export const accountBox = (language: PageLanguage, accountName: string) =>
  html`<div class="account">
    ${language === "zh" ? "连接到这个账号" : "Connects to this account"}
    <strong>${accountName}</strong>
    <span class="hint">
      ${language === "zh" ? "不是你的账号就不要继续。" : "Stop here if it is not yours."}
    </span>
  </div>`;

/** The addresses of these pages are secrets, so they stay out of caches and other sites' logs. */
export const pageHeaders = createMiddleware(async (context, next) => {
  context.header("cache-control", "no-store");
  context.header("referrer-policy", "no-referrer");
  context.header(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  );
  await next();
});
