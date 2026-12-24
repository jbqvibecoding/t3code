import type { Context } from "hono";
import * as z from "zod";

import type { TaskFiles } from "../fileApi.ts";

export const Files: z.ZodType<TaskFiles> = z.object({
  files: z.array(z.object({ path: z.string(), size: z.number(), modifiedAt: z.iso.datetime() })),
  isCut: z.boolean(),
});

export const nameOf = (path: string) => path.split("/").at(-1) ?? path;

/** The type of a picture that every browser shows. Undefined for all other files. */
export function pictureType(path: string): string | undefined {
  const [, ending] = /\.(png|jpe?g|gif|webp)$/i.exec(path) ?? [];
  if (ending === undefined) return undefined;
  return ending.toLowerCase() === "jpg" ? "image/jpeg" : `image/${ending.toLowerCase()}`;
}

/** Some apps' browsers only know the older of the two forms, which cannot hold every name. */
function attachment(path: string): string {
  // Characters that draw as nothing can make a program look like a document.
  const name = nameOf(path).replaceAll(/[\p{Cc}\p{Cf}]/gu, "_");
  const plain = name.replaceAll(/[^\x20-\x7E]|["%\\]/g, "_");
  const exact = encodeURIComponent(name).replaceAll(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16)}`,
  );
  return `attachment; filename="${plain}"; filename*=UTF-8''${exact}`;
}

/**
 * Hands on a file that an agent wrote. It can be a web page, which must never run as one of this
 * service's own: that could approve in the name of whoever opens it.
 */
export async function sendFile(
  context: Context,
  path: string,
  { body, headers }: Response,
): Promise<Response> {
  const length = headers.get("content-length");
  // Hono drops what it would send here unread, which keeps the file open on the computer.
  const isHead = context.req.method === "HEAD";
  if (isHead) await body?.cancel();
  return context.body(isHead || body === null ? "" : body, 200, {
    ...(length === null ? {} : { "content-length": length }),
    "content-type": pictureType(path) ?? "application/octet-stream",
    "content-disposition": attachment(path),
    "content-security-policy": "sandbox; default-src 'none'",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
}
