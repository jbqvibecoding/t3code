import { createMiddleware } from "hono/factory";

/**
 * For addresses that anyone may send to, so that nobody fills the memory. Hono's own limit rebuilds
 * the request, which fails without its adapter's global `Request`.
 */
export const bodyUpTo = (maxBytes: number) =>
  createMiddleware((context, next) =>
    context.req.header("transfer-encoding") !== undefined ||
    Number(context.req.header("content-length") ?? 0) > maxBytes
      ? Promise.resolve(context.json({ error: { code: "too_large" } }, 413))
      : next(),
  );
