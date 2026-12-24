import { expect, it } from "vite-plus/test";

import { renamedCatalogs } from "./translations.ts";

const texts = (text: string) => text.replaceAll("T3 Code", "Acorn");
const before = {
  en: { a1: "Add", a2: "Added", b1: ["Open T3 Code", { k: "1" }], c1: "T3 Code only" },
  de: { a1: "Neu", a2: "Hinzugefügt", b1: ["T3 Code öffnen", { k: "1" }], c1: "Nur T3 Code" },
};

it("carries translations over to texts that read differently now", () => {
  const english = { a1: "Add", a2: "Added", b2: ["Open Acorn", { k: "1" }] };
  expect(renamedCatalogs(before, english, texts)).toEqual({
    en: english,
    de: { a1: "Neu", a2: "Hinzugefügt", b2: ["Acorn öffnen", { k: "1" }] },
  });
});

it("stops at a text it has no translation for", () => {
  expect(() => renamedCatalogs(before, { d1: "New here" }, texts)).toThrow("New here");
});
