import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Brand } from "./brand.ts";
import type { Renaming } from "./renaming.ts";
import { applyEdit, sourceEdits } from "./sourceEdits.ts";

/** The parts of the repository that the desktop app is made from. */
const SHIPS = /^(?:(?:apps\/(?:desktop|server|web)|native|packages|scripts)\/|[^/]+$)/;

const KEEPS_ITS_NAMES = [
  // Says what the app was made from.
  /^apps\/web\/src\/components\/agentLink\/forkedFrom\.ts$/,
  /(?:^|\/)(?:LICEN[CS]E|COPYING|NOTICE)(?:[.-][^/]*)?$/i,
  /^(?:TRADEMARK|README|SECURITY|CONTRIBUTING|AGENTS|CLAUDE)\.md$/,
  /^third-party-licenses\.config\.json$/,
  // Names packages by where they are.
  /^pnpm-lock\.yaml$/,
  // Belongs to the agent's side, and to this tool.
  /^packages\/(?:host-gateway|brand-build)\//,
  // `translations.ts` takes care of these.
  /\/i18n\/translations\/[^/]+\.json$/,
];

/** Lets phones open T3's own app instead of a page. */
const DROPPED = [
  "apps/web/public/.well-known/apple-app-site-association.json",
  "apps/web/public/.well-known/assetlinks.json",
];

/** What git knows and what it does not ignore, so neither build output nor `.env` files. */
function sourceFiles(repo: string): ReadonlyArray<string> {
  const list = NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repo, encoding: "utf8", maxBuffer: 1 << 28 },
  );
  return [...new Set(list.split("\0"))].filter(
    (file) =>
      file !== "" &&
      !file.startsWith(".repos/") &&
      NodeFS.lstatSync(NodePath.join(repo, file), { throwIfNoEntry: false }) !== undefined,
  );
}

/** Copies the repository into `folder` and gives the paths of its files. */
export function copySource(repo: string, folder: string): ReadonlyArray<string> {
  const files = sourceFiles(repo);
  for (const file of files) {
    // Recursive for links to folders, which it takes over as links.
    NodeFS.cpSync(NodePath.join(repo, file), NodePath.join(folder, file), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  return files;
}

/** Mac apps are signed with this when T3 Code's sign-in, which has a list of its own, is not there. */
const MAC_ENTITLEMENTS = NodePath.join(import.meta.dirname, "../entitlements.mac.plist");

/** Gives the copy its new names: exact edits first, which are in T3 Code's words. */
export function renameSource(
  folder: string,
  files: ReadonlyArray<string>,
  brand: Brand,
  renaming: Renaming,
): void {
  const at = (file: string) => NodePath.join(folder, file);
  for (const file of DROPPED) NodeFS.rmSync(at(file));
  NodeFS.copyFileSync(MAC_ENTITLEMENTS, at("apps/desktop/resources/entitlements.mac.plist"));
  for (const edit of sourceEdits(brand)) {
    NodeFS.writeFileSync(
      at(edit.file),
      applyEdit(edit, NodeFS.readFileSync(at(edit.file), "utf8")),
    );
  }
  for (const file of files) {
    if (!SHIPS.test(file) || KEEPS_ITS_NAMES.some((kept) => kept.test(file))) continue;
    if (DROPPED.includes(file) || !NodeFS.lstatSync(at(file)).isFile()) continue;
    const bytes = NodeFS.readFileSync(at(file));
    // A picture, a font, an archive.
    if (bytes.includes(0)) continue;
    const code = bytes.toString("utf8");
    const renamed = renaming.source(file, code);
    if (renamed !== code) NodeFS.writeFileSync(at(file), renamed);
    const { dir, base } = NodePath.parse(file);
    const newBase = renaming.names(base);
    if (newBase !== base) NodeFS.renameSync(at(file), NodePath.join(folder, dir, newBase));
  }
}
