import * as NodeHttp from "node:http";

import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import * as z from "zod";

import { AGENT_LINK_PROTOCOL } from "../agentLinkStreams.ts";
import type { ComputerLinks, LinkUpgrade } from "./computerLinks.ts";
import type { Computers } from "./computers.ts";

export interface LinkApiOptions {
  readonly computers: Computers;
  /** What users call the agent. */
  readonly agentName: string;
}

const PATH = "/agent-link/v1";
const MAX_BODY_BYTES = 4 * 1024;

const Code = z.string().max(50);
const Lookup = z.object({ code: Code });
const NewLink = z.object({ code: Code, name: z.string().trim().min(1).max(200) });
/** 32 random bytes that the computer made. */
const Secret = z.string().regex(/^Bearer [\w-]{43}$/);

const secretIn = (authorization: string | undefined): string | undefined =>
  Secret.safeParse(authorization).data?.slice("Bearer ".length);

const refusal = (context: Context, status: 400 | 401 | 404 | 413, code: string) =>
  context.json({ error: { code } }, status);

/**
 * Anyone may call this, so nobody gets to fill the memory with it. Hono's own limit rebuilds the
 * request, which fails without its adapter's global `Request`.
 */
const smallBody = createMiddleware((context, next) =>
  context.req.header("transfer-encoding") !== undefined ||
  Number(context.req.header("content-length") ?? 0) > MAX_BODY_BYTES
    ? Promise.resolve(refusal(context, 413, "too_large"))
    : next(),
);

/** What the program on a user's computer calls to join an account and to stay in reach. */
export function linkApi({ computers, agentName }: LinkApiOptions): Hono {
  const app = new Hono().basePath(PATH);
  app.use(smallBody);

  app.post("/lookup", async (context) => {
    const { data } = Lookup.safeParse(await context.req.json().catch(() => undefined));
    if (data === undefined) return refusal(context, 400, "invalid_request");
    const accountName = computers.accountOf(data.code);
    if (accountName === undefined) return refusal(context, 404, "code_unknown");
    return context.json({ agentName, accountName });
  });
  app.put("/computer", async (context) => {
    const secret = secretIn(context.req.header("authorization"));
    const { data } = NewLink.safeParse(await context.req.json().catch(() => undefined));
    if (data === undefined || secret === undefined) {
      return refusal(context, 400, "invalid_request");
    }
    return computers.link(data.code, secret, data.name)
      ? context.body(null, 204)
      : refusal(context, 404, "code_unknown");
  });
  app.delete("/computer", async (context) => {
    const secret = secretIn(context.req.header("authorization"));
    const computer = secret === undefined ? undefined : computers.linkedWith(secret);
    if (computer === undefined) return refusal(context, 401, "computer_unknown");
    await computers.unlink(computer.id);
    return context.body(null, 204);
  });
  return app;
}

/** Takes the WebSocket that a linked computer opens, and calls it over that from then on. */
export function acceptLink(computers: Computers, links: ComputerLinks, upgrade: LinkUpgrade): void {
  const [{ url, headers }, socket] = upgrade;
  const refuse = (status: number) => {
    socket.on("error", () => undefined);
    socket.end(
      `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  };
  if (url !== `${PATH}/socket`) return refuse(404);
  const offered = headers["sec-websocket-protocol"]?.split(",").map((name) => name.trim());
  // Its program is from before or after the time of this one.
  if (offered?.includes(AGENT_LINK_PROTOCOL) !== true) return refuse(426);
  const secret = secretIn(headers.authorization);
  const computer = secret === undefined ? undefined : computers.linkedWith(secret);
  if (computer === undefined) return refuse(401);
  links.accept(computer.id, upgrade, () => computers.linkOpened(computer.id));
}
