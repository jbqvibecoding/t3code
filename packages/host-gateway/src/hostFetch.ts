import type { FetchLike } from "@modelcontextprotocol/client";

/** Many times the longest answer. An event stream that gets there is opened again. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
const BRIEF_MS = 15_000;

/** The gateway holds an answer in memory, next to those of every other Host. */
function capped(response: Response): Response {
  let bytes = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes <= MAX_ANSWER_BYTES) controller.enqueue(chunk);
      else controller.error(new TypeError("The Host sent more than the gateway takes."));
    },
  });
  return new Response(response.body?.pipeThrough(counter) ?? null, response);
}

/**
 * Reaches one Host and nothing else. A user types the Host's address and the Host names the pages
 * its sign-in goes through, so either could point the gateway at the network it runs in.
 */
export function hostFetch(host: string, base: FetchLike = fetch): FetchLike {
  const { origin } = new URL(host);
  return async (url, init) => {
    const target = new URL(url);
    if (target.origin !== origin) {
      throw new TypeError(
        `The Host sent the gateway to ${target.origin}, which it does not visit.`,
      );
    }
    return capped(await base(target, { ...init, redirect: "manual" }));
  };
}

/** For a few exchanges that a person waits for. They share one time limit, which starts now. */
export function briefHostFetch(host: string): FetchLike {
  const reach = hostFetch(host);
  const limit = AbortSignal.timeout(BRIEF_MS);
  return (url, init) =>
    reach(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
}
