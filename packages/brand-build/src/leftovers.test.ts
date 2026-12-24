import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Asar from "@electron/asar";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { leftoversIn } from "./leftovers.ts";

let folder: string;
beforeEach(async () => {
  folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "brand-build-"));
});
afterEach(() => NodeFSP.rm(folder, { recursive: true }));

async function app(files: Readonly<Record<string, string | Buffer>>): Promise<string> {
  for (const [file, content] of Object.entries(files)) {
    await NodeFSP.mkdir(NodePath.dirname(NodePath.join(folder, "app", file)), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(folder, "app", file), content);
  }
  return NodePath.join(folder, "app");
}

const icon = Buffer.from("an icon");
const pictures = new Set([NodeCrypto.hash("sha256", icon)]);

it("finds T3 Code wherever it is left", async () => {
  const left = await app({
    "a.js": 'const t3 = 1; say("Welcome to T3 Code");',
    "b.json": '{"url":"https://t3.codes/docs"}',
    "c.exe": Buffer.from("\0T3 Code\0", "utf16le"),
    "d.html": '<path d="M33.4509 93V47.56"/>',
    "e.png": icon,
    "node_modules/lib/f.js": 'say("Patched for T3 Code");',
    "t3code.desktop": "",
  });
  expect(
    leftoversIn(left, pictures)
      .map((found) => found.split(":")[0])
      .toSorted(),
  ).toEqual([
    "a.js",
    "b.json",
    "c.exe",
    "d.html",
    "e.png",
    NodePath.join("node_modules/lib/f.js"),
    "t3code.desktop",
  ]);
});

it("looks inside the app's archive", async () => {
  const packed = await app({ "deep/T3App.js": 'title("T3 Tools")' });
  await Asar.createPackage(packed, NodePath.join(folder, "shipped/app.asar"));
  expect(leftoversIn(NodePath.join(folder, "shipped"), pictures)).toEqual([
    `${NodePath.join("app.asar", "deep/T3App.js")}: T3 Tools`,
  ]);
});

it("accepts names inside the program, the notice, and licences", async () => {
  const renamed = await app({
    "a.js": 'const t3 = T3("t3_task_list", "@t3tools/web", "t3/Host", "x-t3-id", "t3:open");',
    "b.js": 'const from="T3 Code",owner="T3 Tools, Inc.";',
    "c.exe": Buffer.from("\0@t3tools/web\0"),
    "node_modules/lib/d.js": 'types["application/x-t3vm-image"] = ["t3"];',
    LICENSE: "Copyright (c) 2025 T3 Tools Inc",
  });
  expect(leftoversIn(renamed, pictures)).toEqual([]);
});
