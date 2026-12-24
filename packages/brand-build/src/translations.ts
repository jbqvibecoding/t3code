/** One language's texts, by keys that are made from the English text. */
export type Catalog = Readonly<Record<string, unknown>>;

/**
 * The catalogs for the renamed app, whose English one is `english`. A text that reads differently
 * now has a new key: its translations are those of a key that is gone, by what its text has become.
 */
export function renamedCatalogs(
  before: Readonly<Record<string, Catalog>>,
  english: Catalog,
  texts: (text: string) => string,
): Readonly<Record<string, Catalog>> {
  const renamed = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value), (_key, part: unknown) =>
      typeof part === "string" ? texts(part) : part,
    );
  const keysByText = new Map<string, string[]>();
  for (const [key, text] of Object.entries(before.en!)) {
    if (key in english) continue;
    const reads = JSON.stringify(renamed(text));
    keysByText.set(reads, [...(keysByText.get(reads) ?? []), key]);
  }

  const problems: string[] = [];
  const translated = (language: string, catalog: Catalog) =>
    Object.fromEntries(
      Object.entries(english).map(([key, text]) => {
        const reads = JSON.stringify(text);
        const oldKeys = key in before.en! ? [key] : (keysByText.get(reads) ?? []);
        const options = new Set(oldKeys.map((old) => JSON.stringify(renamed(catalog[old]))));
        if (options.size !== 1) problems.push(`${language}: ${options.size} texts for ${reads}`);
        return [key, options.size === 1 ? JSON.parse([...options][0]!) : text];
      }),
    );
  const catalogs = Object.fromEntries(
    Object.entries(before).map(([language, catalog]) => [
      language,
      language === "en" ? english : translated(language, catalog),
    ]),
  );
  if (problems.length > 0) throw new Error(`Cannot carry over:\n${problems.join("\n")}`);
  return catalogs;
}
