#!/usr/bin/env node
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as z from "zod";

import { demoChat } from "./demoChat.ts";
import { startDispatchService } from "./service/dispatchService.ts";
import { chatSettings, serviceSettings } from "./service/serviceSettings.ts";

const USAGE = `Usage:
  chat   Try it. A chat in this terminal stands in for your agent.
  serve  Run the service that your agent calls.
The README says how, and lists the environment variables.
`;

const CHAT_FOLDER = NodePath.join(NodeOS.homedir(), ".t3-host-gateway");

const logTo = (write: (line: string) => void) => (error: unknown) => {
  const { name, message } = error instanceof Error ? error : new Error(String(error));
  write(`${new Date().toISOString()} ${name}: ${message}\n`);
};

async function serve(): Promise<void> {
  const logError = logTo((line) => process.stderr.write(line));
  const service = await startDispatchService(serviceSettings(process.env), logError);
  process.stdout.write(`The service listens on port ${new URL(service.url).port}.\n`);
  await Promise.race([
    NodeEvents.EventEmitter.once(process, "SIGTERM"),
    NodeEvents.EventEmitter.once(process, "SIGINT"),
  ]);
  await service.close();
}

async function chat(): Promise<void> {
  // Not in the terminal, where it would run into the conversation.
  const log = NodePath.join(CHAT_FOLDER, "chat.log");
  await demoChat(
    CHAT_FOLDER,
    chatSettings(process.env),
    logTo((line) => NodeFS.appendFileSync(log, line, { mode: 0o600 })),
  );
}

const [command, ...rest] = process.argv.slice(2);
const run = rest.length > 0 ? undefined : command;
try {
  if (run === "serve") await serve();
  else if (run === "chat") await chat();
  else {
    process.stderr.write(USAGE);
    process.exit(2);
  }
} catch (error) {
  process.stderr.write(
    `${error instanceof z.ZodError ? z.prettifyError(error) : error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}
process.exit(0);
