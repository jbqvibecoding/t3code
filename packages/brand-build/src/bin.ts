import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { replaceArtwork } from "./artwork.ts";
import { type Brand, readBrand } from "./brand.ts";
import { leftoversIn, t3Pictures } from "./leftovers.ts";
import { type Renaming, renamingTo } from "./renaming.ts";
import { copySource, renameSource } from "./sourceCopy.ts";
import { type Catalog, renamedCatalogs } from "./translations.ts";

const REPO = NodePath.resolve(import.meta.dirname, "../../..");
/** Apps whose texts are translated. */
const TRANSLATED = ["apps/web", "apps/desktop"];
const MODEL_LIST = "apps/server/src/provider/model-manifest.json";
/** Marks a folder as this tool's own, which it may empty. */
const OURS = ".brand-build";

const { values: options } = NodeUtil.parseArgs({
  options: {
    brand: { type: "string", default: NodePath.join(import.meta.dirname, "../brand.json") },
    platform: { type: "string" },
    arch: { type: "string" },
    target: { type: "string" },
    signed: { type: "boolean", default: false },
    "source-only": { type: "boolean", default: false },
    check: { type: "string" },
    "work-dir": { type: "string" },
    "output-dir": { type: "string", default: "release" },
  },
});

const say = (text: string) => console.log(`[brand-build] ${text}`);

const readJson = (path: string) => JSON.parse(NodeFS.readFileSync(path, "utf8"));

/** Empties a folder that an earlier run made, and none that holds anything else. */
function workFolder(folder: string): string {
  if (NodeFS.existsSync(folder) && NodeFS.readdirSync(folder).length > 0) {
    if (!NodeFS.existsSync(NodePath.join(folder, OURS))) {
      throw new Error(`${folder} holds something else. Name an empty folder with --work-dir.`);
    }
    NodeFS.rmSync(folder, { recursive: true });
  }
  NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, OURS), "");
  return folder;
}

type Run = (
  program: string,
  args: ReadonlyArray<string>,
  settings?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv },
) => void;

/** Runs programs in the renamed copy, with settings under the names that the copy reads. */
function runnerIn(source: string, brand: Brand, { names }: Renaming): Run {
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).map(([key, value]) => [names(key), value])),
    [names("T3CODE_AGENT_LINK_URL")]: brand.service,
    // T3 Code's build takes it for the place that updates come from, and writes it into the app.
    GITHUB_REPOSITORY: undefined,
    PATH: `${NodePath.join(source, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
  };
  return (program, args, settings) => {
    const { status, error } = NodeChildProcess.spawnSync(program, args, {
      cwd: source,
      stdio: "inherit",
      ...settings,
      env: { ...env, ...settings?.env },
    });
    if (error) throw error;
    if (status !== 0) throw new Error(`${program} ${args.join(" ")} failed.`);
  };
}

function readCatalogs(app: string): Record<string, Catalog> {
  const folder = NodePath.join(app, "src/i18n/translations");
  return Object.fromEntries(
    NodeFS.readdirSync(folder).map((file) => [
      NodePath.parse(file).name,
      readJson(NodePath.join(folder, file)),
    ]),
  );
}

async function renamedCopy(source: string, brand: Brand, renaming: Renaming, run: Run) {
  say(`Copying the source to ${source}`);
  const files = copySource(REPO, source);
  // Before the renaming: the lockfile knows the packages by their old names.
  run(NodePath.join(import.meta.dirname, "../node_modules/.bin/vp"), [
    "install",
    "--frozen-lockfile",
    "--prefer-offline",
  ]);

  say(`Making it ${brand.name}`);
  const before = TRANSLATED.map((app) => readCatalogs(NodePath.join(source, app)));
  renameSource(source, files, brand, renaming);
  await replaceArtwork(source, brand);
  TRANSLATED.forEach((app, index) => {
    const folder = NodePath.join(source, app);
    run(process.execPath, ["node_modules/gt/bin/main.js", "generate"], { cwd: folder });
    const catalogs = renamedCatalogs(before[index]!, readCatalogs(folder).en!, renaming.texts);
    for (const [language, catalog] of Object.entries(catalogs)) {
      NodeFS.writeFileSync(
        NodePath.join(folder, "src/i18n/translations", `${language}.json`),
        `${JSON.stringify(catalog, null, 2)}\n`,
      );
    }
  });
}

/** Packs the copy with T3 Code's own script. Gives the folder it packed in, and the one with the installers. */
function pack(work: string, source: string, brand: Brand, run: Run) {
  const temporary = NodePath.join(work, "temporary");
  const installers = NodePath.join(work, "installers");
  NodeFS.mkdirSync(temporary);
  const given = (["platform", "arch", "target"] as const).flatMap((option) => {
    const value = options[option];
    return value === undefined ? [] : [`--${option}`, value];
  });
  run(
    process.execPath,
    [
      "scripts/build-desktop-artifact.ts",
      ...given,
      ...(options.signed ? ["--signed"] : []),
      "--build-version",
      brand.version,
      "--output-dir",
      installers,
      "--keep-stage",
      "--verbose",
    ],
    { env: { TMPDIR: temporary, TEMP: temporary, TMP: temporary } },
  );
  const stage = NodeFS.readdirSync(temporary).find((name) => name.includes("-stage-"));
  if (stage === undefined) throw new Error(`Nothing was packed in ${temporary}.`);
  return { packed: NodePath.join(temporary, stage, "app/dist"), installers };
}

/** Stops the build at anything that still names or shows T3 Code. */
function refuseLeftovers(folder: string): void {
  say(`Looking for what is left of T3 Code in ${folder}`);
  const found = leftoversIn(folder, t3Pictures(REPO));
  if (found.length > 0) {
    throw new Error(`Still T3 Code's, in ${found.length} places:\n${found.join("\n")}`);
  }
}

function handOver(source: string, installers: string): void {
  const folder = NodePath.resolve(options["output-dir"]);
  NodeFS.mkdirSync(folder, { recursive: true });
  const files = NodeFS.readdirSync(installers)
    .filter((name) => !name.startsWith("builder-"))
    .map((name) => NodePath.join(installers, name));
  for (const file of [...files, NodePath.join(source, MODEL_LIST)]) {
    NodeFS.copyFileSync(file, NodePath.join(folder, NodePath.basename(file)));
    say(NodePath.join(folder, NodePath.basename(file)));
  }
}

async function build(brand: Brand): Promise<void> {
  const work = workFolder(
    NodePath.resolve(
      options["work-dir"] ?? NodePath.join(NodeOS.tmpdir(), "brand-build", brand.id),
    ),
  );
  const source = NodePath.join(work, "source");
  const renaming = renamingTo(brand);
  const run = runnerIn(source, brand, renaming);
  await renamedCopy(source, brand, renaming, run);
  if (options["source-only"]) return;
  const { packed, installers } = pack(work, source, brand, run);
  refuseLeftovers(packed);
  handOver(source, installers);
}

if (options.check !== undefined) {
  refuseLeftovers(NodePath.resolve(options.check));
} else {
  const { version } = readJson(NodePath.join(REPO, "apps/server/package.json"));
  await build(readBrand(options.brand, version));
}
