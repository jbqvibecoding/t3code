import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Asar from "@electron/asar";

import { isJavaScript, textSpans } from "./jsTexts.ts";

/** T3's names, however they are written. Broader than what is replaced, so as to find what was missed. */
const T3 =
  /pingdotgg|t3[\s_-]?code(?!x|page|range)|t3[\s-]?tools|t3\.(?:codes|chat|tools)|(?<![a-z0-9])t3(?![a-z0-9])/i;

/** Names that the parts of the program use between them. Nobody gets to see these. */
const INTERNAL = new RegExp(
  [
    // Packages, services, tools, settings.
    /@t3tools\//,
    /^t3\/(?=[A-Za-z])/,
    /(?<![A-Za-z0-9])t3(?=_[a-z*]|[-_](?:$|\$))/,
    /T3(?=_[A-Z])/,
    // Files, events, styles and the like.
    /(?<![A-Za-z0-9])t3(?!-code\b|\.(?:codes|chat|tools)\b)(?=[-:.][a-z])/,
    /(?<=\.well-known\/|urn:|[_$])t3(?=[/:])/,
    /(?<=\{)t3(?=:)/,
    /(?<=^unknown-)t3$/,
    // Headers and marks in messages.
    /T3-(?=(?:Mode-Limit|Sender-Thread|Link-|Head-Moved-At|INSIGHT-))/,
    // What a workflow's code calls, and what a Windows script calls its own.
    /T3(?=\.workflow\b|;)/,
    /(?<=-Namespace )T3(?= )|(?<=\[)T3(?=\.Env\])/,
    // Libraries that T3 publishes, which are not T3 Code.
    /pingdotgg(?=\/audio\.cpp)|(?<![A-Za-z0-9])t3(?=-\d{4}\.)/,
    // Other people's: a keyword of a language, short names in packed code, packed data.
    /(?<=\|)t3(?=\|)|(?<![A-Za-z0-9])[tT]3(?=\()/,
    /[A-Za-z0-9+/=]{300,}/,
  ]
    .map(({ source }) => source)
    .join("|"),
  "g",
);

/** These have to name T3 Code: the notice as it stands in `forkedFrom.ts`, and the licences. */
const NOTICE = /(["'`])T3 Code\1[^"'`]{0,40}(["'`])T3 Tools, Inc\.\2/g;
const LICENCES = /(?:^|[\\/])(?:LICEN[CS]ES?(?:\.[^\\/]*)?|third-party-licenses\.json)$/i;

/** How the drawing of T3's wordmark starts. */
const WORDMARK = "M33.4509 93";

/** The place of T3's name in a text, with some of what is around it. */
function namesT3(text: string): string | undefined {
  const match = T3.exec(text);
  return match
    ? text.slice(Math.max(0, match.index - 40), match.index + 40).replaceAll(/\s+/g, " ")
    : undefined;
}

/** For programs and other people's packages, where a short `t3` can be anything. */
const FULL_NAMES =
  /T3 ?Code|t3code|T3 Tools|(?<!@)t3tools|t3\.(?:codes|chat)|pingdotgg(?!\/audio\.cpp)/;
const OTHERS_PACKAGE = /node_modules[\\/](?!@t3tools[\\/])/;

function inFile(path: string, bytes: Buffer): string | undefined {
  const raw = bytes.toString("latin1");
  if (raw.includes(WORDMARK)) return "the drawing of T3's wordmark";
  if (bytes.includes(0)) {
    return (FULL_NAMES.exec(raw) ?? FULL_NAMES.exec(bytes.toString("utf16le")))?.[0];
  }
  if (!/t3|pingdotgg/i.test(raw) || LICENCES.test(path)) return undefined;
  const code = bytes.toString("utf8").replace(NOTICE, (notice) => notice.replaceAll("T3", ""));
  const spans = isJavaScript(path) ? textSpans(path, code) : [{ start: 0, end: code.length }];
  const isOthers = OTHERS_PACKAGE.test(path);
  for (const { start, end } of spans) {
    const text = code.slice(start, end);
    const found = isOthers ? FULL_NAMES.exec(text)?.[0] : namesT3(text.replaceAll(INTERNAL, ""));
    if (found !== undefined) return found;
  }
  return undefined;
}

interface AppFile {
  readonly path: string;
  readonly read: () => Buffer;
}

function* filesIn(folder: string, below = ""): Generator<AppFile> {
  for (const entry of NodeFS.readdirSync(NodePath.join(folder, below), { withFileTypes: true })) {
    const path = NodePath.join(below, entry.name);
    const full = NodePath.join(folder, path);
    if (entry.isDirectory()) yield* filesIn(folder, path);
    else if (entry.name.endsWith(".asar")) yield* filesInArchive(full, path);
    else if (entry.isFile()) yield { path, read: () => NodeFS.readFileSync(full) };
  }
}

function* filesInArchive(archive: string, path: string): Generator<AppFile> {
  for (const listed of Asar.listPackage(archive, { isPack: false })) {
    const name = listed.slice(1);
    const entry = Asar.statFile(archive, name);
    // Those that are unpacked lie beside the archive.
    if (!("size" in entry) || entry.unpacked) continue;
    yield { path: NodePath.join(path, name), read: () => Asar.extractFile(archive, name) };
  }
}

const hash = (bytes: Buffer) => NodeCrypto.hash("sha256", bytes);

/** T3 Code's icons in all their sizes. */
export const t3Pictures = (repo: string): ReadonlySet<string> =>
  new Set(
    ["assets", "apps/web/public"]
      .flatMap((folder) => [...filesIn(NodePath.join(repo, folder))])
      .filter(({ path }) => /\.(?:png|ico|svg)$/.test(path))
      .map(({ read }) => hash(read())),
  );

/** Everything in the app at `folder` that still names or shows T3 Code. */
export function leftoversIn(folder: string, pictures: ReadonlySet<string>): ReadonlyArray<string> {
  const found: string[] = [];
  for (const { path, read } of filesIn(folder)) {
    // Inside an archive are names that only the program itself uses.
    if (!path.includes(".asar") && namesT3(path)) found.push(`${path}: its name`);
    const bytes = read();
    if (pictures.has(hash(bytes))) found.push(`${path}: T3's icon`);
    const text = inFile(path, bytes);
    if (text !== undefined) found.push(`${path}: ${text}`);
  }
  return found;
}
