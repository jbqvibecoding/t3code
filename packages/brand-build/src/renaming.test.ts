import { describe, expect, it } from "vite-plus/test";

import type { Brand } from "./brand.ts";
import { renamingTo } from "./renaming.ts";

const acorn: Brand = {
  name: "Acorn Agent",
  id: "acorn",
  publisher: "Oak Ltd",
  appId: "com.oak.acorn",
  version: "1.0.0",
  website: "https://oak.example",
  help: "https://oak.example/help",
  privacy: "https://oak.example/privacy",
  service: "https://agent.oak.example",
  downloads: "https://oak.example/files",
  icon: "icon.png",
};
const { texts, source } = renamingTo(acorn);

describe("renaming", () => {
  it.each([
    ["Open T3 Code to go on.", "Open Acorn Agent to go on."],
    ["Updates come from T3.", "Updates come from Acorn Agent."],
    ["Start a T3 thread", "Start an Acorn Agent thread"],
    ["T3-Connect-Konto", "Acorn Agent-Connect-Konto"],
    ["重启 T3，然后停止 t3，再试", "重启 Acorn Agent，然后停止 acorn，再试"],
    ["Run `npx t3@latest serve` or t3.", "Run `acorn serve` or acorn."],
    ["branches such as t3/add-search", "branches such as acorn/add-search"],
    ["~/.t3/userdata", "~/.acorn/userdata"],
    ["t3code://agent-link", "acorn://agent-link"],
    ["T3CODE_HOME", "ACORN_HOME"],
    ["com.t3tools.t3code", "com.oak.acorn"],
    ["https://github.com/pingdotgg/t3code/issues/new", "https://oak.example/help"],
    ["https://t3.codes/privacy-policy", "https://oak.example/privacy"],
    ["© T3 Tools Inc.", "© Oak Ltd"],
  ])("%s", (text, renamed) => {
    expect(texts(text)).toBe(renamed);
  });

  it.each([
    "@t3tools/contracts",
    "t3/orchestration/Orchestrator",
    "t3_task_list",
    "T3_CODEX_HOME",
    "x-t3-client",
    "t3-citation://1",
    "/.well-known/t3/environment",
    "T3-Mode-Limit",
    "[!T3-INSIGHT-1]",
    "pingdotgg/audio.cpp",
  ])("leaves %s, which only the program uses", (text) => {
    expect(texts(text)).toBe(text);
  });

  it("keeps to plain letters where Rust takes no others", () => {
    const { names } = renamingTo({ ...acorn, name: "橡果" });
    expect(names('b"T3 Code\\n", "T3 Code"')).toBe('b"acorn\\n", "橡果"');
  });

  it("tells the texts in code from the code", () => {
    expect(source("a.ts", 'const t3 = T3.open("Open T3", `${t3}\\nT3 runs t3`);')).toBe(
      'const t3 = T3.open("Open Acorn Agent", `${t3}\\nAcorn Agent runs acorn`);',
    );
  });
});
