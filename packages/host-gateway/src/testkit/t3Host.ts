import * as NodeChildProcess from "node:child_process";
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

const freePort = async (): Promise<number> => {
  const server = NodeNet.createServer().listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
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
  readonly #folder: string;
  readonly #port: number;
  #server: NodeChildProcess.ChildProcess | undefined;
  /** A test run that is cut short must not leave a server behind. */
  readonly #killOnExit = () => void this.#server?.kill("SIGKILL");

  private constructor(folder: string, port: number) {
    this.#folder = folder;
    this.#port = port;
    this.origin = `http://127.0.0.1:${port}`;
  }

  /** `agents` adds ACP agents by instance id, each a script this Node runs. */
  static async start(agents: Readonly<Record<string, string>> = {}): Promise<T3Host> {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-host-gateway-"));
    const host = new T3Host(folder, await freePort());
    process.once("exit", host.#killOnExit);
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
        defaultModelSelection: { instanceId: "replay", model: "multi-turn" },
        providerInstances: {
          ...Object.fromEntries(
            REAL_PROVIDERS.map((driver) => [driver, { driver, enabled: false }]),
          ),
          replay: agent(NodePath.join(SERVER, "scripts/dev-replay-agent.ts")),
          ...Object.fromEntries(Object.entries(agents).map(([id, script]) => [id, agent(script)])),
        },
      }),
    );
    await host.boot();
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

  /**
   * Approves a sign-in page as its user does, so that nothing runs without their approval. Returns
   * where the browser is sent next.
   */
  async approveSignIn(page: URL): Promise<string> {
    const pairing = JSON.parse(await this.t3("auth", "pairing", "create", "--json")) as {
      readonly credential: string;
    };
    const response = await fetch(`${this.origin}/oauth/mcp/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authorization: Object.fromEntries(page.searchParams),
        decision: { _tag: "pairing-code", access: "approval-required", code: pairing.credential },
      }),
    });
    if (!response.ok) throw new Error(`The host refused the sign-in: ${await response.text()}`);
    return ((await response.json()) as { readonly redirectTo: string }).redirectTo;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.crash();
    process.off("exit", this.#killOnExit);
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
      T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS: "127.0.0.1",
      T3CODE_TELEMETRY_ENABLED: "false",
    };
  }
}
