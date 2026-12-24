import * as z from "zod";

import type { ServiceSettings } from "./dispatchService.ts";

const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const origin = z
  .url("Set the https:// address users reach this service at.")
  .transform((value) => new URL(value))
  .refine(({ protocol, origin }) => protocol === "https:" || LOOPBACK.test(origin), {
    error: "Use https://. T3 Code sends sign-ins back to nothing else.",
  })
  .refine(({ pathname, search }) => pathname === "/" && search === "", {
    error: "Leave out the path. The service needs a domain of its own.",
  })
  .transform((url) => url.origin);

const API_KEY = "Set a long random key, such as one from `openssl rand -hex 32`.";
const CALLBACK_SECRET = "Set `whsec_` followed by the output of `openssl rand -base64 32`.";
const ENCRYPTION_KEY = "Set the output of `openssl rand -base64 32`, and keep a copy of it.";
const COMPUTER_DOMAINS = "Set domains such as `t3coderelay.com`, with commas between them.";
const APP_SCHEME = "Set what comes before `://` in the links that open your program.";

const download = z
  .url({ protocol: /^https$/, error: "Set the https:// address of the installer." })
  .optional();

const Environment = z.object({
  PUBLIC_URL: origin,
  AGENT_NAME: z.string("Set what your users call your agent.").trim().min(1).max(40),
  API_KEY: z.string(API_KEY).regex(/^[\w.~+/-]{32,}=*$/, API_KEY),
  CALLBACK_URL: z.url({
    protocol: /^https?$/,
    error: "Set the address of your agent that takes notices.",
  }),
  CALLBACK_SECRET: z
    .string(CALLBACK_SECRET)
    .regex(/^whsec_[A-Za-z0-9+/]{32,}=*$/, CALLBACK_SECRET)
    .transform((secret) => Buffer.from(secret.slice("whsec_".length), "base64")),
  ENCRYPTION_KEY: z
    .string(ENCRYPTION_KEY)
    .transform((key) => Buffer.from(key, "base64"))
    .refine((key) => key.length === 32, ENCRYPTION_KEY),
  DATABASE: z.string().min(1).default("t3-host-gateway.db"),
  PORT: z.coerce.number().int().min(0).max(65_535).default(8787),
  COMPUTER_DOMAINS: z
    .string()
    .default("t3coderelay.com")
    .transform((domains) => domains.split(",").map((domain) => domain.trim().toLowerCase()))
    .pipe(z.array(z.string().regex(/^[\w-]+(\.[\w-]+)+$/, COMPUTER_DOMAINS))),
  APP_SCHEME: z
    .string()
    .regex(/^[a-z][a-z\d.+-]*$/, APP_SCHEME)
    .optional(),
  DOWNLOAD_MAC: download,
  DOWNLOAD_MAC_INTEL: download,
  DOWNLOAD_WINDOWS: download,
  DOWNLOAD_LINUX: download,
});

/** Throws a `ZodError` that names every variable that is missing or wrong. */
export function serviceSettings(environment: NodeJS.ProcessEnv): ServiceSettings {
  const variables = Environment.parse(environment);
  return {
    publicUrl: variables.PUBLIC_URL,
    agentName: variables.AGENT_NAME,
    apiKey: variables.API_KEY,
    callbackUrl: variables.CALLBACK_URL,
    callbackSecret: variables.CALLBACK_SECRET,
    encryptionKey: variables.ENCRYPTION_KEY,
    databasePath: variables.DATABASE,
    port: variables.PORT,
    computerDomains: variables.COMPUTER_DOMAINS,
    program: {
      scheme: variables.APP_SCHEME,
      downloads: {
        mac: variables.DOWNLOAD_MAC,
        windows: variables.DOWNLOAD_WINDOWS,
        linux: variables.DOWNLOAD_LINUX,
      },
      intelMacDownload: variables.DOWNLOAD_MAC_INTEL,
    },
  };
}
