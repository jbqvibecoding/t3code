import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** What `brand.json` holds. The README says what each part is for. */
export interface Brand {
  readonly name: string;
  readonly id: string;
  readonly publisher: string;
  readonly appId: string;
  readonly version: string;
  readonly website: string;
  readonly help: string;
  readonly privacy: string;
  readonly service: string;
  readonly downloads: string;
  /** The path of a square PNG. */
  readonly icon: string;
}

// A name ends up in code, installer scripts and translated sentences, where other signs would need
// escaping, each in its own way.
const NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N} .-]*[\p{L}\p{N}])?$/u;
const T3 = /(?:^|[^a-z])t3|t3code/i;

/** Plain enough to stand in any code, whatever quotes are around it. */
const HTTPS = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(\/[\w.~%-]+)*$/;
/** The demo chat of `packages/host-gateway`, to try the app on one computer without a server. */
const THIS_COMPUTER = /^http:\/\/127\.0\.0\.1:\d+$/;
const isHttps = (value: string, originOnly = false) => {
  const match = HTTPS.exec(value);
  return match !== null && (!originOnly || match[1] === undefined);
};

const RULES: ReadonlyArray<readonly [keyof Brand, (value: string) => boolean, string]> = [
  [
    "name",
    (name) => NAME.test(name) && name.length <= 40,
    "up to 40 letters, digits, spaces, . or -",
  ],
  [
    "id",
    (id) => /^[a-z][a-z0-9]{2,29}$/.test(id),
    "3 to 30 lowercase letters and digits, a letter first",
  ],
  [
    "publisher",
    (name) => /^[^"'`\\$<>{}\n]{1,100}$/.test(name),
    "a name without quotes, brackets, $ or \\",
  ],
  [
    "appId",
    (id) => /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,}$/i.test(id),
    "like com.example.product",
  ],
  ["version", (version) => /^\d+\.\d+\.\d+$/.test(version), "like 1.0.0"],
  ["website", (url) => isHttps(url, true), "an https address without a path or a / at its end"],
  ["help", (url) => isHttps(url), "an https address without a / at its end"],
  ["privacy", (url) => isHttps(url), "an https address without a / at its end"],
  [
    "service",
    (url) => isHttps(url, true) || THIS_COMPUTER.test(url),
    "an https address without a path or a / at its end, or http://127.0.0.1 with a port",
  ],
  ["downloads", (url) => isHttps(url), "an https address without a / at its end"],
];

const parts = (version: string) => version.split(".").map(Number);

function isOlder(version: string, than: string): boolean {
  const [mine, other] = [parts(version), parts(than)];
  const first = mine.findIndex((part, index) => part !== other[index]);
  return first !== -1 && mine[first]! < other[first]!;
}

/** Reads and checks a brand. `t3Version` is that of the T3 Code source it is for. */
export function readBrand(path: string, t3Version: string): Brand {
  const brand = JSON.parse(NodeFS.readFileSync(path, "utf8")) as Brand;
  const problems = RULES.flatMap(([key, holds, rule]) => {
    const value: unknown = brand[key];
    return typeof value === "string" && holds(value) ? [] : [`"${key}" must be ${rule}.`];
  });
  for (const key of ["name", "id", "publisher", "appId", "website"] as const) {
    if (T3.test(String(brand[key]))) problems.push(`"${key}" must not name T3: see TRADEMARK.md.`);
  }
  // T3 Code asks what its model list allows for a version of its own.
  if (problems.length === 0 && isOlder(brand.version, t3Version)) {
    problems.push(`"version" must not be lower than T3 Code's own here, ${t3Version}.`);
  }
  if (problems.length > 0) throw new Error(`${path}:\n${problems.join("\n")}`);
  return { ...brand, icon: NodePath.resolve(NodePath.dirname(path), brand.icon) };
}
