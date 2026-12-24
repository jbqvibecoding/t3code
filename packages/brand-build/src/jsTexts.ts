import { parseSync, Visitor } from "oxc-parser";

export interface TextSpan {
  readonly start: number;
  readonly end: number;
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

export const isJavaScript = (path: string) => SOURCE_FILE.test(path);

/**
 * Where a source file holds text rather than code: strings, the fixed parts of templates, and text
 * between JSX tags. Quotes are left out. In order, without overlaps.
 */
export function textSpans(path: string, code: string): ReadonlyArray<TextSpan> {
  const { program, errors } = parseSync(path, code, { sourceType: "unambiguous" });
  if (errors.length > 0) throw new Error(`Cannot read ${path}: ${errors[0]!.message}`);

  const spans: TextSpan[] = [];
  new Visitor({
    Literal(node) {
      if (typeof node.value === "string") spans.push({ start: node.start + 1, end: node.end - 1 });
    },
    TemplateElement(node) {
      spans.push({ start: node.start, end: node.end });
    },
    JSXText(node) {
      spans.push({ start: node.start, end: node.end });
    },
  }).visit(program);
  return spans.sort((left, right) => left.start - right.start);
}
