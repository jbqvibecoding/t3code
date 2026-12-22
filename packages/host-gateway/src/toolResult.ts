/** A Host answered with a shape this gateway does not know, so its version is likely too new or old. */
export class UnexpectedResultError extends Error {
  override readonly name = "UnexpectedResultError";
}

/** Reads the few fields the gateway relies on out of a tool result, and names one that is missing. */
export class ToolResult {
  readonly #tool: string;
  readonly #fields: Readonly<Record<string, unknown>>;

  constructor(tool: string, value: unknown) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new UnexpectedResultError(`${tool} returned no object.`);
    }
    this.#tool = tool;
    this.#fields = value as Readonly<Record<string, unknown>>;
  }

  string(field: string): string {
    const value = this.#fields[field];
    if (typeof value === "string") return value;
    throw new UnexpectedResultError(`${this.#tool} returned no \`${field}\` text.`);
  }

  optionalString(field: string): string | undefined {
    const value = this.#fields[field];
    return typeof value === "string" ? value : undefined;
  }

  number(field: string): number {
    const value = this.#fields[field];
    if (typeof value === "number") return value;
    throw new UnexpectedResultError(`${this.#tool} returned no \`${field}\` number.`);
  }

  flag(field: string): boolean {
    return this.#fields[field] === true;
  }

  value(field: string): unknown {
    return this.#fields[field];
  }

  object(field: string): ToolResult {
    return new ToolResult(`${this.#tool} ${field}`, this.#fields[field]);
  }

  /** Empty when the Host left the field out, as it does for some empty lists. */
  objects(field: string): ReadonlyArray<ToolResult> {
    const value = this.#fields[field];
    return Array.isArray(value)
      ? value.map((entry) => new ToolResult(`${this.#tool} ${field}`, entry))
      : [];
  }

  strings(field: string): ReadonlyArray<string> {
    const value = this.#fields[field];
    return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  }
}
