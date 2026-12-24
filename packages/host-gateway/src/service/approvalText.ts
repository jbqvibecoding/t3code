import { html } from "hono/html";

const PICTURE = String.raw`(?=\p{Emoji})\p{Extended_Pictographic}`;
/** What holds an emoji together: joiners between two pictures, and the signs that choose a look. */
const IN_EMOJI = [
  String.raw`(?<=${PICTURE}[\uFE0F\u{1F3FB}-\u{1F3FF}]?)\u200D(?=${PICTURE})`,
  String.raw`(?<=${PICTURE})[\uFE0E\uFE0F]`,
  String.raw`(?<=[\d#*])\uFE0F(?=\u20E3)`,
].join("|");
/** A line feed and a tab draw as themselves. */
const UNDRAWN = new RegExp(
  String.raw`(?!${IN_EMOJI})[\0-\x08\x0B-\x1F\x7F-\x9F\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]+`,
  "gu",
);

const nameOf = (character: string) =>
  `U+${character.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * Text as a computer will take it, which is not always how it looks: some characters draw as
 * nothing, and others reorder what is beside them. Those show up by name.
 */
export function shownAsIs(text: string) {
  const parts: Array<unknown> = [];
  let end = 0;
  for (const { 0: undrawn, index } of text.matchAll(UNDRAWN)) {
    parts.push(text.slice(end, index), html`<mark>${[...undrawn].map(nameOf).join(" ")}</mark>`);
    end = index + undrawn.length;
  }
  return html`${parts}${text.slice(end)}`;
}
