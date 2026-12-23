import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import type { FetchLike } from "@modelcontextprotocol/client";
import { WebSocketServer } from "ws";

import {
  AGENT_LINK_MAX_FRAME_BYTES,
  AGENT_LINK_PROTOCOL,
  AgentLinkStreams,
} from "../agentLinkStreams.ts";

/** Answers that `Response` refuses to give a body. */
const WITHOUT_BODY = new Set([204, 205, 304]);

/** `fetch` for a server that is not at the end of an address but of a stream. */
function fetchOver(open: () => NodeStream.Duplex): FetchLike {
  return (input, init) =>
    new Promise((resolve, reject) => {
      const { pathname, search } = new URL(input);
      const request = NodeHttp.request({
        createConnection: open,
        path: `${pathname}${search}`,
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(init?.signal ? { signal: init.signal } : {}),
      });
      request.on("error", reject);
      request.once("response", (answer) => {
        const { statusCode: status = 502, headersDistinct } = answer;
        const headers = new Headers();
        for (const [name, values = []] of Object.entries(headersDistinct)) {
          for (const value of values) headers.append(name, value);
        }
        if (WITHOUT_BODY.has(status)) {
          answer.resume();
          resolve(new Response(null, { status, headers }));
        } else {
          const body = NodeStream.Readable.toWeb(answer) as ReadableStream<Uint8Array>;
          resolve(new Response(body, { status, headers }));
        }
      });
      request.end(init?.body);
    });
}

export type LinkUpgrade = readonly [
  request: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: Buffer,
];

/** The WebSocket that each linked computer keeps open to the service, which calls it over that. */
export class ComputerLinks {
  readonly #links = new Map<string, AgentLinkStreams>();
  readonly #server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: AGENT_LINK_MAX_FRAME_BYTES,
    handleProtocols: (offered) => offered.has(AGENT_LINK_PROTOCOL) && AGENT_LINK_PROTOCOL,
  });

  /** Takes a computer's request to open one. Its previous one ends: the computer has given it up. */
  accept(computerId: string, [request, socket, head]: LinkUpgrade, onOpen: () => void): void {
    this.#server.handleUpgrade(request, socket, head, (webSocket) => {
      this.end(computerId);
      const link = new AgentLinkStreams(webSocket);
      this.#links.set(computerId, link);
      webSocket.once("close", () => {
        if (this.#links.get(computerId) === link) this.#links.delete(computerId);
      });
      onOpen();
    });
  }

  /** Calls one computer. Rejects at once while it has no link. */
  fetch(computerId: string): FetchLike {
    return fetchOver(() => {
      const link = this.#links.get(computerId);
      if (link === undefined) throw new Error("The computer is not connected.");
      return link.open();
    });
  }

  end(computerId: string): void {
    this.#links.get(computerId)?.close();
    this.#links.delete(computerId);
  }

  close(): void {
    for (const link of this.#links.values()) link.close();
    this.#links.clear();
  }
}
