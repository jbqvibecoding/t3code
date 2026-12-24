import { type Context, Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import * as z from "zod";

import { HostRefusedError, HostUnreachableError, SignInRequiredError } from "../hostConnection.ts";
import { SignInFailedError } from "../hostOAuth.ts";
import { TaskStateError } from "../taskTracker.ts";
import { ServiceError } from "./computers.ts";
import { linkApi } from "./linkApi.ts";
import { LinkCallError } from "./linkCalls.ts";
import { linkPages, type LinkPagesOptions } from "./linkPages.ts";
import { languageOf, pageHeaders } from "./pageFrame.ts";
import { phonePages } from "./phonePages.ts";
import {
  connectedPage,
  connectPage,
  deadLinkPage,
  type SignInTrouble,
  troublePage,
} from "./signInPages.ts";
import { sendFile } from "./taskFiles.ts";

export interface HttpApiOptions extends LinkPagesOptions {
  /** What the agent proves itself with. It may act for every user. */
  readonly apiKey: string;
  readonly onError: (error: unknown) => void;
}

/** T3 Code's own limit for one message. */
const MAX_MESSAGE_CHARS = 120_000;
/** T3 Code shows 100 characters of the name an app goes by, and this comes after the agent's. */
const MAX_ACCOUNT_NAME_CHARS = 50;
/** Ties a sign-in to the browser that started it, so that nobody can be sent into the middle of one. */
const SIGN_IN_COOKIE = "sign_in";
const SIGN_IN_SECONDS = 60 * 60;

const Id = z.string().regex(/^[\w.-]{1,100}$/, "Use up to 100 letters, digits, `.`, `_` and `-`.");
const Message = z.string().trim().min(1).max(MAX_MESSAGE_CHARS);

const NewConnectLink = z.object({
  accountName: z.string().trim().min(1).max(MAX_ACCOUNT_NAME_CHARS),
});
const NewComputer = NewConnectLink.extend({ url: z.string().max(2_000) });
const NewTask = z.object({
  id: Id.optional(),
  computerId: z.string().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  message: Message,
  model: z.object({ instanceId: z.string().min(1), model: z.string().min(1) }).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
});
const FollowUp = z.object({ id: Id.optional(), message: Message });
const Reply = z.object({
  key: z.string(),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
});

const body = async <Schema extends z.ZodType>(context: Context, schema: Schema) =>
  schema.parse(await context.req.json().catch(() => undefined));

/** What went wrong, in words the agent's model can act on. */
function failure(error: unknown): readonly [ContentfulStatusCode, code: string, message: string] {
  if (error instanceof z.ZodError) return [400, "invalid_request", z.prettifyError(error)];
  if (error instanceof ServiceError) {
    return [error.code === "not_found" ? 404 : 422, error.code, error.message];
  }
  if (error instanceof TaskStateError) return [409, "not_now", error.message];
  if (error instanceof SignInRequiredError) {
    return [409, "sign_in_required", "The user has to sign in again at the computer's connectUrl."];
  }
  const isLinkCall = error instanceof LinkCallError;
  if (error instanceof HostUnreachableError || (isLinkCall && error.trouble === "unreachable")) {
    return [503, "computer_offline", "The computer did not answer. Try again once it is online."];
  }
  if (isLinkCall) return [404, "not_found", "This task has no such file in its folder."];
  if (error instanceof HostRefusedError) return [422, "refused", error.message];
  return [500, "internal", "The service failed. Its log says why."];
}

const problem = (code: string, message: string) => ({ error: { code, message } });

/**
 * The agent's API under `/v1`, the one for users' computers under `/agent-link`, and the pages for
 * the users themselves.
 */
export function httpApi(options: HttpApiOptions): Hono {
  const app = new Hono();
  app.get("/healthz", (context) => context.text("ok"));
  serveAgent(app, options);
  app.route("/", linkApi(options));
  app.route("/", linkPages(options));
  app.route("/", phonePages(options));
  serveSignIns(app, options);
  app.notFound((context) =>
    context.json(problem("not_found", "There is nothing at this address."), 404),
  );
  app.onError((error, context) => {
    if (error instanceof HTTPException) return error.getResponse();
    const [status, code, message] = failure(error);
    if (status === 500) options.onError(error);
    return context.json(problem(code, message), status);
  });
  return app;
}

function serveAgent(app: Hono, { computers, apiKey }: HttpApiOptions): void {
  const api = app.basePath("/v1/users/:userId");
  const unauthorized = {
    message: problem("unauthorized", "Send the API key as `Authorization: Bearer <key>`."),
  };
  api.use(
    bearerAuth({
      token: apiKey,
      noAuthenticationHeader: unauthorized,
      invalidAuthenticationHeader: unauthorized,
      invalidToken: unauthorized,
    }),
  );

  api.post("/connect-links", async (context) => {
    const { accountName } = await body(context, NewConnectLink);
    return context.json(computers.connectLink(context.req.param("userId"), accountName));
  });
  api.post("/computers", async (context) => {
    const { url, accountName } = await body(context, NewComputer);
    return context.json(await computers.add(context.req.param("userId"), url, accountName));
  });
  api.get("/computers", async (context) =>
    context.json({ computers: await computers.list(context.req.param("userId")) }),
  );
  api.delete("/computers/:computerId", async (context) => {
    const { userId, computerId } = context.req.param();
    return context.json(await computers.remove(userId, computerId));
  });

  api.post("/tasks", async (context) =>
    context.json(
      await computers.startTask(context.req.param("userId"), await body(context, NewTask)),
    ),
  );
  api.get("/tasks", async (context) =>
    context.json({ tasks: await computers.tasks(context.req.param("userId")) }),
  );
  api.get("/tasks/:taskId", async (context) => {
    const { userId, taskId } = context.req.param();
    return context.json(await computers.task(userId, taskId));
  });
  api.get("/tasks/:taskId/files", async (context) => {
    const { userId, taskId } = context.req.param();
    return context.json(await computers.files(userId, taskId));
  });
  // Its path is in the query, where nothing on the way takes `..` or a second `/` out of it.
  api.get("/tasks/:taskId/file", async (context) => {
    const { userId, taskId } = context.req.param();
    const path = context.req.query("path") ?? "";
    const { signal } = context.req.raw;
    return sendFile(context, path, await computers.file(userId, taskId, path, signal));
  });
  api.post("/tasks/:taskId/messages", async (context) => {
    const { userId, taskId } = context.req.param();
    const { message, id } = await body(context, FollowUp);
    return context.json(await computers.followUp(userId, taskId, message, id));
  });
  api.post("/tasks/:taskId/answers", async (context) => {
    const { userId, taskId } = context.req.param();
    const { key, answers } = await body(context, Reply);
    return context.json(await computers.answer(userId, taskId, key, answers));
  });
  api.post("/tasks/:taskId/stop", async (context) => {
    const { userId, taskId } = context.req.param();
    return context.json(await computers.stop(userId, taskId));
  });
}

function serveSignIns(app: Hono, options: HttpApiOptions): void {
  const { computers, agentName, publicUrl, onError } = options;
  const pages = app.basePath("/connect/:computerId");
  // The user's form leads on to a page of T3 Code, wherever that is.
  pages.use(pageHeaders("*"), async (context, next) => {
    if (computers.record(context.req.param("computerId")) === undefined) {
      return context.html(deadLinkPage(languageOf(context), agentName), 404);
    }
    await next();
  });
  const start = (computerId: string) => `/connect/${computerId}`;
  const trouble = (context: Context, computerId: string, what: SignInTrouble) =>
    context.html(troublePage(languageOf(context), what, start(computerId)), 400);

  pages.get("/", async (context) => {
    const computerId = context.req.param("computerId");
    const { status, signInEndsAt } = await computers.view(computerId);
    const parties = { agentName, accountName: computers.record(computerId)?.accountName ?? "" };
    return context.html(
      status === "sign_in_required"
        ? connectPage(languageOf(context), parties, start(computerId))
        : connectedPage(languageOf(context), parties, signInEndsAt, start(computerId)),
    );
  });

  // Not on GET, which chat apps also send, to preview the link.
  pages.post("/", async (context) => {
    const computerId = context.req.param("computerId");
    try {
      const page = await computers.beginSignIn(computerId);
      setCookie(context, SIGN_IN_COOKIE, page.searchParams.get("state") ?? "", {
        path: start(computerId),
        httpOnly: true,
        sameSite: "Lax",
        secure: publicUrl.startsWith("https:"),
        maxAge: SIGN_IN_SECONDS,
      });
      return context.redirect(page.href, 303);
    } catch (error) {
      onError(error);
      return trouble(context, computerId, "unreachable");
    }
  });

  pages.get("/done", async (context) => {
    const computerId = context.req.param("computerId");
    if (getCookie(context, SIGN_IN_COOKIE) !== context.req.query("state")) {
      return trouble(context, computerId, "unfinished");
    }
    try {
      await computers.finishSignIn(computerId, context.req.url);
      // Leaves the code out of the browser's history, and nothing to repeat on a reload.
      return context.redirect(start(computerId), 303);
    } catch (error) {
      onError(error);
      const reason = error instanceof SignInFailedError ? error.reason : undefined;
      const isUsers = reason === "denied" || reason === "wrong_access";
      return trouble(context, computerId, isUsers ? reason : "unfinished");
    }
  });
}
