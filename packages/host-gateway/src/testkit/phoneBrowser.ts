/** What a page of the service showed. */
export interface ShownPage {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  /** Where a form led to. */
  readonly next: string | null;
  /** The first request that the page can answer. */
  readonly request: string;
}

/**
 * A phone's browser on the pages of the service. Unlike a real one it sends its cookie to every
 * computer's pages, as somebody would who tries how far one gets with it.
 */
export class PhoneBrowser {
  readonly #service: string;
  #cookie = "";

  constructor(service: string) {
    this.#service = service;
  }

  /** Scans what a computer shows, which can also be a used code. */
  async pair(shown: { readonly url: string; readonly code: string }): Promise<ShownPage> {
    return this.#visit(shown.url, { code: shown.code });
  }

  open(address: string): Promise<ShownPage> {
    return this.#visit(address);
  }

  /** Presses a button under a request. `from` is the site whose page has the button. */
  decide(task: string, request: string, decision: string, from?: string): Promise<ShownPage> {
    return this.#visit(`${task}/approvals`, { request, decision }, from);
  }

  fillIn(task: string, request: string, value: string): Promise<ShownPage> {
    return this.#visit(`${task}/secrets`, { request, "value:": value });
  }

  async #visit(
    address: string,
    form?: Readonly<Record<string, string>>,
    origin = this.#service,
  ): Promise<ShownPage> {
    const response = await fetch(address, {
      redirect: "manual",
      headers: { cookie: this.#cookie, origin },
      ...(form === undefined ? {} : { method: "POST", body: new URLSearchParams(form) }),
    });
    this.#cookie = response.headers.get("set-cookie")?.split(";")[0] ?? this.#cookie;
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      next: response.headers.get("location"),
      request: /name="request" value="([^"]+)"/.exec(text)?.[1] ?? "",
    };
  }
}
