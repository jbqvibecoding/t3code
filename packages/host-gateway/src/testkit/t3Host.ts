import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

const SERVER = NodeURL.fileURLToPath(new URL("../../../../apps/server/", import.meta.url));

/** Set to the `t3` program of a release to run the same tests against what users install. */
const RELEASE = process.env.T3_HOST_BINARY;
const COMMAND = RELEASE ?? process.execPath;
const COMMAND_ARGS = RELEASE === undefined ? [NodePath.join(SERVER, "src/bin.ts")] : [];

const REAL_PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "muse",
  "pi",
  "opencode",
  "antigravity",
] as const;

/**
 * Below the ports that systems hand out to outgoing connections, because one of these could take
 * the port before its server listens there, or while that is down.
 */
export const freePort = async (): Promise<number> => {
  const port = NodeCrypto.randomInt(10_000, 32_768);
  const server = NodeNet.createServer().listen(port, "127.0.0.1");
  const isFree = await NodeEvents.EventEmitter.once(server, "listening").then(
    () => true,
    () => false,
  );
  if (!isFree) return freePort();
  server.close();
  await NodeEvents.EventEmitter.once(server, "close");
  return port;
};

/**
 * A real T3 Code host on a folder and home of its own, driving the free replay agent. Real
 * providers are off, so a test cannot spend the developer's own plans.
 */
export class T3Host implements AsyncDisposable {
  readonly origin: string;
  /** The service of the agent that this host's program belongs to, from the next `boot` on. */
  agentService: string | undefined;
  readonly #folder: string;
  readonly #port: number;
  #server: NodeChildProcess.ChildProcess | undefined;
  #userToken: Promise<string> | undefined;

  private constructor(folder: string, port: number) {
    this.#folder = folder;
    this.#port = port;
    this.origin = `http://127.0.0.1:${port}`;
  }

  /** Nothing runs until `boot`. `agents` adds ACP agents by instance id, each a script. */
  static async create(agents: Readonly<Record<string, string>> = {}): Promise<T3Host> {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-host-gateway-"));
    const host = new T3Host(folder, await freePort());
    const agent = (script: string) => ({
      driver: "acpRegistry",
      enabled: true,
      config: { source: "local", commandPath: process.execPath, commandArgs: [script] },
    });
    await NodeFSP.mkdir(NodePath.join(folder, "home"));
    await NodeFSP.mkdir(NodePath.join(folder, "base", "userdata"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(folder, "base", "userdata", "settings.json"),
      JSON.stringify({
        providerInstances: {
          ...Object.fromEntries(
            REAL_PROVIDERS.map((driver) => [driver, { driver, enabled: false }]),
          ),
          replay: agent(NodePath.join(SERVER, "scripts/dev-replay-agent.ts")),
          ...Object.fromEntries(Object.entries(agents).map(([id, script]) => [id, agent(script)])),
        },
      }),
    );
    return host;
  }

  get mcpUrl(): string {
    return `${this.origin}/mcp`;
  }

  /** A file that goes away with the host. */
  file(name: string): string {
    return NodePath.join(this.#folder, name);
  }

  async boot(): Promise<void> {
    const server = NodeChildProcess.spawn(
      COMMAND,
      this.#args("serve", "--host", "127.0.0.1", "--port", String(this.#port)),
      { env: this.#env(), stdio: ["ignore", "pipe", "inherit"] },
    );
    this.#server = server;
    const lines = NodeReadline.createInterface({ input: server.stdout });
    const output: Array<string> = [];
    await new Promise<void>((resolve, reject) => {
      server.once("exit", () => reject(new Error(`The host did not start:\n${output.join("\n")}`)));
      lines.on("line", (line) => {
        output.push(line);
        if (line.includes("server is ready")) resolve();
      });
    });
  }

  /** Ends the server at once, as a crash or a power cut does. */
  async crash(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (server === undefined || server.exitCode !== null) return;
    server.kill("SIGKILL");
    await NodeEvents.EventEmitter.once(server, "exit");
  }

  /** Runs this host's own `t3` command, which acts for the person at the machine. */
  async t3(...args: ReadonlyArray<string>): Promise<string> {
    const child = NodeChildProcess.spawn(COMMAND, this.#args(...args), {
      env: this.#env(),
      stdio: ["ignore", "pipe", "inherit"],
    });
    const output = await Array.fromAsync(child.stdout);
    return Buffer.concat(output as Array<Buffer>)
      .toString()
      .trim();
  }

  /** The session of a user who has T3 Code open. Kept, because every `t3` command takes seconds. */
  userToken(): Promise<string> {
    this.#userToken ??= this.t3("auth", "session", "issue", "--token-only");
    return this.#userToken;
  }

  /** Approves a sign-in page as its user does. Returns where the browser is sent next. */
  async approveSignIn(page: URL, access = "approval-required"): Promise<string> {
    const { credential } = await this.#post<{ credential: string }>("/api/auth/pairing-token", {});
    const { redirectTo } = await this.#post<{ redirectTo: string }>("/oauth/mcp/decision", {
      authorization: Object.fromEntries(page.searchParams),
      decision: { _tag: "pairing-code", access, code: credential },
    });
    return redirectTo;
  }

  /** Connects this computer to its agent as its user does in the program. */
  async linkAgent(code: string): Promise<void> {
    await this.#post("/api/agent-link/connect", { code });
  }

  /** What the program shows on the computer's screen for a phone to scan. */
  async phoneCode(): Promise<{ readonly url: string; readonly code: string }> {
    return this.#post("/api/agent-link/phone-code", {});
  }

  async unlinkAgent(): Promise<void> {
    await this.#post("/api/agent-link/disconnect", {});
  }

  async #post<Body>(path: string, body: object): Promise<Body> {
    const authorization = `Bearer ${await this.userToken()}`;
    const response = await fetch(`${this.origin}${path}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as Body;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.crash();
    await NodeFSP.rm(this.#folder, { recursive: true, force: true, maxRetries: 5 });
  }

  #args(...args: ReadonlyArray<string>): Array<string> {
    return [...COMMAND_ARGS, ...args, "--base-dir", NodePath.join(this.#folder, "base")];
  }

  #env(): NodeJS.ProcessEnv {
    const home = NodePath.join(this.#folder, "home");
    return {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: this.#folder,
      T3CODE_TELEMETRY_ENABLED: "false",
      ...(this.agentService === undefined ? {} : { T3CODE_AGENT_LINK_URL: this.agentService }),
    };
  }
}
