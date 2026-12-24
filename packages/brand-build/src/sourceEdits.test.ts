import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { readBrand } from "./brand.ts";
import { applyEdit, sourceEdits } from "./sourceEdits.ts";

const HERE = import.meta.dirname;

// Says so when T3 Code's source has moved on, before anybody waits for a build.
it("still fits T3 Code's source", () => {
  const files = new Map<string, string>();
  for (const edit of sourceEdits(readBrand(NodePath.join(HERE, "../brand.json"), "0.0.0"))) {
    const path = NodePath.join(HERE, "../../..", edit.file);
    const code = files.get(path) ?? NodeFS.readFileSync(path, "utf8");
    files.set(path, applyEdit(edit, code));
  }
  expect(files.size).toBeGreaterThan(0);
});
