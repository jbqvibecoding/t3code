import * as NodeEvents from "node:events";
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { createAdaptorServer } from "@hono/node-server";
import type { Hono } from "hono";

import { ComputerLinks } from "./computerLinks.ts";
import { Computers, type ComputersOptions } from "./computers.ts";
import { httpApi } from "./httpApi.ts";
import { acceptLink } from "./linkApi.ts";
import type { ProgramAddresses } from "./linkPages.ts";
import { NoticeDelivery } from "./noticeDelivery.ts";
import { ServiceDatabase } from "./serviceDatabase.ts";

export interface ServiceSettings extends Pick<ComputersOptions, "agentName" | "computerDomains"> {
  readonly databasePath: string;
  /** 32 bytes. */
  readonly encryptionKey: Uint8Array;
  readonly apiKey: string;
  readonly callbackUrl: string;
  readonly callbackSecret: Uint8Array;
  /** Where users reach the service. This machine's own address when they only use it from here. */
  readonly publicUrl?: string;
  readonly program?: ProgramAddresses;
  /** All interfaces unless given. */
  readonly hostname?: string;
  /** 0 takes a free one. */
  readonly port: number;
}

export interface DispatchService {
  /** Where this machine reaches it. */
  readonly url: string;
  /** Tasks go on without it, and are picked up at the next start. */
  readonly close: () => Promise<void>;
}

/** Hands users' tasks to the agents on their computers, for one agent that calls it over HTTP. */
export async function startDispatchService(
  settings: ServiceSettings,
  onError: (error: unknown) => void,
): Promise<DispatchService> {
  const { callbackUrl, callbackSecret, apiKey, agentName, computerDomains } = settings;
  const database = new ServiceDatabase(settings.databasePath, settings.encryptionKey);
  let api: Hono | undefined;
  const server = createAdaptorServer({
    fetch: (request) => api?.fetch(request) ?? new Response(null, { status: 503 }),
    // The MCP client tells an answer apart with `instanceof Response`, which a replaced one fails.
    overrideGlobalObjects: false,
  }) as NodeHttp.Server;
  try {
    server.listen(settings.port, settings.hostname);
    await NodeEvents.EventEmitter.once(server, "listening");
  } catch (error) {
    database.close();
    throw error;
  }
  const url = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  const publicUrl = settings.publicUrl ?? url;
  const notices = new NoticeDelivery({ database, callbackUrl, callbackSecret, onError });
  const links = new ComputerLinks();
  const computers = new Computers({
    database,
    notices,
    links,
    publicUrl,
    agentName,
    computerDomains,
    onError,
  });
  const program = settings.program ?? { downloads: {} };
  api = httpApi({ computers, apiKey, agentName, publicUrl, program, onError });
  server.on("upgrade", (...upgrade) => acceptLink(computers, links, upgrade));
  notices.open();
  computers.open();
  return {
    url,
    close: async () => {
      const closed = NodeEvents.EventEmitter.once(server, "close");
      server.close();
      // First, so that calls still waiting for a computer end and get an answer.
      await computers.close();
      links.close();
      await notices.close();
      server.closeAllConnections();
      await closed;
      database.close();
    },
  };
}
