import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { type Browser, chromium, type Page } from "playwright-core";

import { readBrand } from "./brand.ts";
import { renamingTo } from "./renaming.ts";

/**
 * Goes through an installed app as its user does: connects it to an agent, approves a task on a
 * phone, gets the task's file, and closes the window, after which it must go on working. Needs a
 * screen, and a user account in which the app never ran. An agent that follows a script does the
 * tasks, so this costs nothing.
 */
const { values: options } = NodeUtil.parseArgs({
  options: {
    app: { type: "string" },
    brand: { type: "string", default: NodePath.join(import.meta.dirname, "../brand.json") },
    /** For the pages in the user's browser and on the phone. Without it, the Chrome that is installed. */
    browser: { type: "string" },
    pictures: { type: "string", default: "try-installed-app" },
  },
});
if (options.app === undefined) throw new Error("Name the installed program with --app.");
const program = options.app;
const brand = readBrand(options.brand, "0.0.0");
const { names } = renamingTo(brand);

const GATEWAY = NodePath.resolve(import.meta.dirname, "../../host-gateway/src");
const API_KEY = "k".repeat(40);
const ACCOUNT = "Ann Lee";
const FILE = { file: "report.txt", text: "Twelve invoices, 3,480 in all.\n" };
const PATIENCE_MS = 60_000;

const started = performance.now();
const say = (text: string) =>
  console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)}s  ${text}`);

async function until<Result>(
  what: string,
  look: () => Promise<Result | undefined | false> | Result | undefined | false,
): Promise<Result> {
  for (const deadline = performance.now() + PATIENCE_MS; performance.now() < deadline;) {
    const seen = await look();
    if (seen !== undefined && seen !== false) return seen;
    await NodeTimersPromises.setTimeout(250);
  }
  throw new Error(`Gave up waiting for ${what}.`);
}

function insist(what: string, holds: boolean): void {
  if (!holds) throw new Error(`Not so: ${what}`);
  say(what);
}

let pictures = 0;
async function picture(page: Page, name: string): Promise<void> {
  pictures += 1;
  // Lets what moves come to rest.
  await NodeTimersPromises.setTimeout(700);
  await page.screenshot({ path: NodePath.join(options.pictures, `${pictures}-${name}.png`) });
}

async function freePort(): Promise<number> {
  const server = NodeNet.createServer().listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  server.close();
  return port;
}

const children: Array<NodeChildProcess.ChildProcess> = [];
function start(command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) {
  const child = NodeChildProcess.spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(child);
  return child;
}
const isRunning = ({ exitCode, signalCode }: NodeChildProcess.ChildProcess) =>
  exitCode === null && signalCode === null;

/** The service that the user's agent calls, as it is deployed, and the agent's side of it. */
async function startService() {
  const url = `http://127.0.0.1:${await freePort()}`;
  const notices = NodeHttp.createServer((request, response) => {
    request.resume();
    response.writeHead(204).end();
  }).listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(notices, "listening");
  start(process.execPath, [NodePath.join(GATEWAY, "bin.ts"), "serve"], {
    PUBLIC_URL: url,
    PORT: new URL(url).port,
    AGENT_NAME: "Atlas",
    API_KEY,
    CALLBACK_URL: `http://127.0.0.1:${(notices.address() as NodeNet.AddressInfo).port}`,
    CALLBACK_SECRET: `whsec_${Buffer.alloc(32, 1).toString("base64")}`,
    ENCRYPTION_KEY: Buffer.alloc(32, 2).toString("base64"),
    DATABASE: ":memory:",
    APP_SCHEME: brand.id,
  });
  await until("the service", () =>
    fetch(`${url}/healthz`).then(
      ({ ok }) => ok,
      () => false,
    ),
  );
  const ask = async (method: string, path: string, body?: object) => {
    const response = await fetch(`${url}/v1/users/ann${path}`, {
      method,
      headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${await response.text()}`);
    return response;
  };
  return {
    url,
    ask,
    computer: async () => (await (await ask("GET", "/computers")).json()).computers[0],
  };
}

/** Leaves the scripted agent as the only one, so that nothing here can spend anybody's plan. */
function writeSettings(home: string): void {
  const off = ["claudeAgent", "codex", "cursor", "opencode", "antigravity", "muse", "pi"];
  const commandArgs = [NodePath.join(GATEWAY, "testkit/obedientAgent.ts")];
  const files = {
    "client-settings.json": { language: "en" },
    "settings.json": {
      providerInstances: {
        ...Object.fromEntries(off.map((driver) => [driver, { driver, enabled: false }])),
        scripted: {
          driver: "acpRegistry",
          enabled: true,
          config: { source: "local", commandPath: process.execPath, commandArgs },
        },
      },
    },
  };
  const folder = NodePath.join(home, "userdata");
  NodeFS.mkdirSync(folder, { recursive: true });
  for (const [name, settings] of Object.entries(files)) {
    NodeFS.writeFileSync(NodePath.join(folder, name), JSON.stringify(settings));
  }
}

/** Opens a link as a browser does: the system finds the program that takes it. */
function openLink(link: string): void {
  const platform = HostProcess.Platform.defaultValue();
  const [command, ...args] =
    platform === "darwin"
      ? (["open"] as const)
      : platform === "win32"
        ? (["rundll32.exe", "url.dll,FileProtocolHandler"] as const)
        : // Without a desktop, `xdg-open` cannot start a program that has a space in its path.
          (["gio", "open"] as const);
  start(command, [...args, link]);
}

async function walk(browsers: Array<Browser>): Promise<void> {
  const home = NodePath.join(NodeOS.homedir(), `.${brand.id}`);
  const t3Home = NodePath.join(NodeOS.homedir(), ".t3");
  const hadT3 = NodeFS.existsSync(t3Home);
  if (NodeFS.existsSync(home)) throw new Error(`The app ran before in this account: ${home}`);
  writeSettings(home);

  const service = await startService();
  const debugPort = await freePort();
  const open = (...args: ReadonlyArray<string>) =>
    start(program, args, { [names("T3CODE_AGENT_LINK_URL")]: service.url });
  const app = open(`--remote-debugging-port=${debugPort}`);
  const inside = await until("the app", () =>
    chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`).catch(() => undefined),
  );
  browsers.push(inside);
  const windows = () =>
    inside
      .contexts()
      .flatMap((context) => context.pages())
      .filter((page) => page.url().startsWith(`${brand.id}://`));
  const window = await until("its window", () => windows()[0]);
  await window.getByRole("heading", { level: 1 }).waitFor({ timeout: PATIENCE_MS });
  await picture(window, "first-start");
  say(`“${await window.title()}” opens`);

  const web = await chromium.launch(
    options.browser === undefined ? { channel: "chrome" } : { executablePath: options.browser },
  );
  browsers.push(web);
  const connectLink = await service.ask("POST", "/connect-links", { accountName: ACCOUNT });
  const linkPage = await web.newPage({ locale: "en-US" });
  await linkPage.goto((await connectLink.json()).connectUrl);
  await picture(linkPage, "link");
  const connect = linkPage.getByRole("link", { name: "Connect", exact: true });
  openLink((await connect.getAttribute("href")) ?? "");
  const question = window.getByRole("alertdialog");
  await question.waitFor({ timeout: PATIENCE_MS });
  insist("the link asks whose agent it is", (await question.innerText()).includes(ACCOUNT));
  await picture(window, "connect");
  await question.getByRole("button", { name: "Connect", exact: true }).click();
  const computer = await until("the computer to be online", async () => {
    const seen = await service.computer();
    return seen?.status === "online" && seen;
  });
  say(`connected as ${computer.name}`);
  await picture(window, "connected");

  await window.getByRole("button", { name: "Set up later" }).click();
  await window.evaluate(() => {
    location.hash = "#/settings/agent";
  });
  await window.getByRole("button", { name: "Add a phone" }).click();
  const code = await window.locator("code").first().innerText();
  await picture(window, "phone-code");
  const login = window.getByRole("switch", { name: "Open at sign-in" });
  insist("it opens at sign-in", (await login.getAttribute("aria-checked")) === "true");

  const phone = await web.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: "en-US",
  });
  await phone.goto(`${service.url}/computers/${computer.id}/phones`);
  await phone.locator("input[name=code]").fill(code);
  await phone.locator("button.main").click();
  await window.getByText("1 phone can approve.").waitFor();
  say("the phone is paired");
  await picture(window, "phone-paired");

  const give = (id: string, title: string, orders: ReadonlyArray<object>) =>
    service.ask("POST", "/tasks", {
      id,
      title,
      model: { instanceId: "scripted", model: "default" },
      message: JSON.stringify(orders),
    });
  const task = (id: string, status: string) =>
    until(`task “${id}” to be ${status}`, async () => {
      const seen = await (await service.ask("GET", `/tasks/${id}`)).json();
      if (seen.status === "failed") throw new Error(`Task “${id}” failed: ${seen.problem}`);
      return seen.status === status && seen;
    });
  await give("report", "Add up the invoices", [
    { do: "ask", command: "node add-up-invoices.mjs > report.txt" },
    { do: "write", ...FILE },
  ]);
  const { link: taskLink } = await task("report", "waiting_approval");
  await phone.goto(taskLink);
  await picture(phone, "phone-asked");
  await phone.getByRole("button", { name: "Approve", exact: true }).click();
  await task("report", "completed");
  const file = await service.ask("GET", `/tasks/report/file?path=${FILE.file}`);
  insist("approved on the phone, its file came back", (await file.text()) === FILE.text);
  await phone.goto(taskLink);
  await picture(phone, "phone-done");

  await window.evaluate(() => globalThis.close());
  await until("the window to close", () => windows().length === 0);
  await give("later", "One more", [{ do: "write", file: "a.txt", text: "a" }]);
  await task("later", "completed");
  insist("it goes on working without a window", isRunning(app) && windows().length === 0);
  open();
  await until("its window again", () => windows()[0]);
  say("opening it again brings the window back");

  app.kill();
  await until(
    "the computer to be offline",
    async () => (await service.computer()).status === "offline",
  );
  say("after quitting it is offline");
  insist("T3 Code's own folder is untouched", hadT3 || !NodeFS.existsSync(t3Home));
}

NodeFS.mkdirSync(options.pictures, { recursive: true });
const browsers: Array<Browser> = [];
try {
  await walk(browsers);
  say("All of it works.");
} catch (error) {
  const pages = browsers.flatMap((browser) => browser.contexts()).flatMap((one) => one.pages());
  for (const page of pages) await picture(page, "failed").catch(() => undefined);
  throw error;
} finally {
  for (const browser of browsers) await browser.close().catch(() => undefined);
  for (const child of children.filter(isRunning)) child.kill("SIGKILL");
}
process.exit(0);
