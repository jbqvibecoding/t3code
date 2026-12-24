import type { Brand } from "./brand.ts";
import { isJavaScript, textSpans } from "./jsTexts.ts";

type Rule = readonly [find: RegExp, put: string];

const capitalized = (id: string) => `${id[0]!.toUpperCase()}${id.slice(1)}`;

/** For file names and headers, which take no other script. */
const plainName = ({ name, id }: Brand) =>
  /^[\x20-\x7e]+$/.test(name) ? name.replaceAll(" ", "-") : id;

/** These read the same in code and in text. In order: a later rule would break up what an earlier one finds. */
function nameRules(brand: Brand): ReadonlyArray<Rule> {
  const host = new URL(brand.website).host;
  const { id } = brand;
  const vendor = brand.appId.replace(/\.[^.]+$/, "");
  return [
    [
      /https:\/\/raw\.githubusercontent\.com\/pingdotgg\/t3code\/main\/[\w/.-]*(?=\/model-manifest\.json)/g,
      brand.downloads,
    ],
    [/https:\/\/github\.com\/pingdotgg\/t3code\/releases\b[\w\-./]*/g, brand.website],
    [/https:\/\/github\.com\/pingdotgg\/t3code\b(?:(?!#\$)[\w\-./#?=%~])*/g, brand.help],
    // Not a page of this name on GitHub, which would be somebody else's.
    [/pingdotgg\/t3code\b/g, host],
    [/t3code@users\.noreply\.github\.com/g, `noreply@${host}`],
    [/https:\/\/t3\.codes\/privacy-policy/g, brand.privacy],
    [/https:\/\/t3\.codes\/docs\/[\w\-./]*/g, brand.help],
    [/https:\/\/t3\.codes\/(?:download|terms-of-service[\w#-]*)/g, brand.website],
    [/(?:hello|noreply)@t3\.codes/g, `noreply@${host}`],
    [/https:\/\/(?:(?:latest|nightly)\.)?(?:(?:app|ingest)\.)?t3\.codes/g, brand.website],
    [/(?:(?:latest|nightly)\.)?(?:app\.)?t3\.(?:codes|chat|tools)\b/g, host],

    [/(?<=registry\.npmjs\.org\/)t3(?=\/)/g, id],
    [/(?<=\.codex-)t3\b/g, id],
    [/com\.t3tools\.t3code/gi, brand.appId],
    [/com\.t3tools\b/g, vendor],
    [/com\/t3tools\b/g, vendor.replaceAll(".", "/")],
    [/T3 Tools’/g, `${brand.publisher}’s`],
    [/T3 Tools(?:,? Inc\.?)?/g, brand.publisher],
    // Rust takes no other script in these.
    [/T3 Code(?<=\bb"[^"\n]*)/g, plainName(brand)],
    [/T3\s+Code/g, brand.name],
    [/T3%20Code/g, encodeURIComponent(brand.name)],
    [/T3\s+(?=(?:Connect|Chat)\b)/g, `${brand.name} `],

    [/T3Tools(?=\\|\.Policies)/g, capitalized(id)],
    [/T3-Code/g, plainName(brand)],
    [/T3CODE/g, id.toUpperCase()],
    [/T3Code/g, capitalized(id)],
    // The model list on the web has this field for T3 Code itself.
    [/t3Code(?!Range)/g, `${id}App`],
    // T3 Code goes by all three in one place, so they must stay three names.
    [/t3([-_])code(?![a-z])/g, `${id}$1app`],
    [/(?<!oxlint-plugin-)t3code(?![a-z])/g, id],
    [
      /\bt3-(?=(?:resource-monitor|apple-speech|browser-secret|chrome-headless-shell|(?:kde|hyprland|\$\{input\.backend\})-snap-shot)\b)/g,
      `${id}-`,
    ],
  ];
}

/** These are names only where people read them. In code, `T3` and `t3` are parts of other names. */
function textRules(brand: Brand): ReadonlyArray<Rule> {
  const { name, id } = brand;
  return [
    ...(/^[aeiou]/i.test(name) ? [[/\b([Aa]) (?=T3\b)/g, "$1n "] as const] : []),
    // After a line break too, which is `\n` in code.
    [/(?<!(?<!\\)\w|[.[$-]|-Namespace )T3(?=$|[\s,:!?'’"`)…]|\.(?:[\s`]|$)|[^\x00-\x7f])/g, name],
    // `T3-managed`, `T3-Konto`. Between the server and its clients, `T3-Mode-Limit` and others are names.
    [/(?<![\w.[$!-])T3(?=-(?!(?:Mode-Limit|Sender-Thread|Link-\w+|Head-Moved-At)\b)\p{L})/gu, name],
    // The command is not on npm, where its name would be somebody else's.
    [/\b(?:sudo )?npx (?:--yes )?t3(?:@latest)?(?=$|[\s`"'.,)\\])/g, id],
    [
      /(?<![\w.$@{-])t3(?=$|[\s`"'@,;?!)\\]|:\s|\.(?:json|cmd|exe|mjs|tgz)\b|\.(?:[\s`]|$)|#build|-(?:Befehl|kommando)|[^\x00-\x7f])/g,
      id,
    ],
    // A branch, such as `t3/add-search`. At the start of a string it is a name inside the code.
    [/(?<=[\s`"'(])t3(?=\/)/g, id],
    [/(?<=^|[\s/\\"'`(~])\.t3(?=$|[\s/\\"'`)])/g, `.${id}`],
    [/\brefs\/t3\//g, `refs/${id}/`],
  ];
}

export interface Renaming {
  /** For anything: source code, settings, scripts. */
  readonly names: (text: string) => string;
  /** For text that people read. */
  readonly texts: (text: string) => string;
  /** For a whole file: its names, and the texts inside it. */
  readonly source: (path: string, code: string) => string;
}

export function renamingTo(brand: Brand): Renaming {
  const apply = (rules: ReadonlyArray<Rule>) => (text: string) =>
    rules.reduce((renamed, [find, put]) => renamed.replace(find, put), text);
  const names = apply(nameRules(brand));
  const lone = apply(textRules(brand));

  return {
    names,
    texts: (text) => lone(names(text)),
    source: (path, code) => {
      if (!/t3/i.test(code)) return code;
      const renamed = names(code);
      if (!isJavaScript(path)) return lone(renamed);
      let result = "";
      let done = 0;
      for (const { start, end } of textSpans(path, renamed)) {
        result += renamed.slice(done, start) + lone(renamed.slice(start, end));
        done = end;
      }
      return result + renamed.slice(done);
    },
  };
}
