import { html } from "hono/html";

import { shownAsIs } from "./approvalText.ts";
import { LinkCallError } from "./linkCalls.ts";
import { framed, type PageLanguage } from "./pageFrame.ts";
import { nameOf, pictureType } from "./taskFiles.ts";

/** Longer than most scripts, and still quick to open on a phone. */
const MAX_SHOWN_BYTES = 200_000;

const ZH = {
  cut: "太长了，这里只显示开头。下载后能看到全部。",
  notShown: "这种文件在这里打不开，请下载后查看。",
  download: "下载",
  back: "返回任务",
  missing: "找不到这个文件",
  missingText: "它可能已经被删掉、移走或改名了。",
};
const EN: typeof ZH = {
  cut: "Too long, so this is only its beginning. Download it to see all of it.",
  notShown: "This kind of file cannot be shown here. Download it to open it.",
  download: "Download",
  back: "Back to the task",
  missing: "This file is not there",
  missingText: "It may have been deleted, moved or renamed.",
};
const wordsIn = (language: PageLanguage) => (language === "zh" ? ZH : EN);

const UNITS = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;

export function shownSize(language: PageLanguage, bytes: number): string {
  const step = Math.min(Math.floor(Math.log10(Math.max(bytes, 1)) / 3), UNITS.length - 1);
  const format = { style: "unit", unit: UNITS[step] ?? "byte", maximumFractionDigits: 1 } as const;
  return new Intl.NumberFormat(language, format).format(bytes / 1000 ** step);
}

/** The beginning of a file, or undefined when it is not text. Drops the rest unread. */
async function textOf(
  file: Response,
): Promise<{ readonly text: string; readonly isCut: boolean } | undefined> {
  const chunks: Array<Uint8Array> = [];
  let length = 0;
  try {
    for await (const chunk of file.body ?? []) {
      chunks.push(chunk);
      length += chunk.byteLength;
      if (length > MAX_SHOWN_BYTES) break;
    }
  } catch (cause) {
    throw new LinkCallError("unreachable", { cause });
  }
  const isCut = length > MAX_SHOWN_BYTES;
  const bytes = Buffer.concat(chunks).subarray(0, MAX_SHOWN_BYTES);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: isCut });
    return text.includes("\0") ? undefined : { text: text.replaceAll("\r\n", "\n"), isCut };
  } catch {
    return undefined;
  }
}

export interface FilePage {
  readonly path: string;
  /** Undefined when there is none. This reads it. */
  readonly file: Response | undefined;
  /** Where its bytes are. */
  readonly downloadUrl: string;
  readonly taskUrl: string;
}

/** Lets a phone see what a file says, such as a script before it approves running it. */
export async function filePage(language: PageLanguage, page: FilePage) {
  const { path, file, downloadUrl, taskUrl } = page;
  const words = wordsIn(language);
  const back = html`<p><a href="${taskUrl}">${words.back}</a></p>`;
  if (file === undefined) {
    return framed(language, {
      title: words.missing,
      body: html`<p>${shownAsIs(path)}</p>
        <p>${words.missingText}</p>
        ${back}`,
    });
  }
  const name = nameOf(path);
  const size = shownSize(language, Number(file.headers.get("content-length")));
  const bytesUrl = `${downloadUrl}?path=${encodeURIComponent(path)}`;
  const picture = html`<p><img src="${bytesUrl}" alt="" /></p>`;
  let content = picture;
  if (pictureType(path) === undefined) {
    const shown = await textOf(file);
    content =
      shown === undefined
        ? html`<p>${words.notShown}</p>`
        : html`<pre dir="auto">${shownAsIs(shown.text)}</pre>
            ${shown.isCut ? html`<p>${words.cut}</p>` : ""}`;
  } else {
    await file.body?.cancel();
  }
  return framed(language, {
    title: name,
    body: html`
      <p>${name === path ? "" : html`${shownAsIs(path)} · `}${size}</p>
      ${content}
      <a class="main" href="${bytesUrl}">${words.download}</a>
      ${back}
    `,
  });
}
