import * as NodeCrypto from "node:crypto";

import {
  auth,
  type AuthProvider,
  Client,
  discoverOAuthServerInfo,
  type FetchLike,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

import { briefHostFetch } from "./hostFetch.ts";
import { ToolResult } from "./toolResult.ts";

/** A finished sign-in. A Host issues no refresh token, so it ends at `expiresAt`. */
export interface HostSignIn {
  /** New for every sign-in. A Host only recognises a repeated `clientRequestId` within one. */
  readonly id: string;
  readonly accessToken: string;
  /** Epoch milliseconds. */
  readonly expiresAt?: number;
}

/** A sign-in the user has yet to finish in the browser. */
export interface PendingSignIn {
  readonly state: string;
  readonly verifier: string;
  readonly redirectUrl: string;
  readonly client: StoredOAuthClientInformation;
  readonly discovery?: OAuthDiscoveryState;
}

export interface HostCredentials {
  readonly signIn?: HostSignIn;
  readonly pending?: PendingSignIn;
}

/** One Host's. The access token starts work on that machine: encrypt it at rest. */
export interface CredentialStore {
  readonly loadCredentials: () => Promise<HostCredentials | undefined>;
  readonly saveCredentials: (credentials: HostCredentials) => Promise<void>;
}

export type SignInFailure =
  /** The user turned it down on the Host's page. */
  | "denied"
  /** Approved as anything but Supervised. Less cannot start tasks, and more is not needed. */
  | "wrong_access"
  /** Not started here, or a newer one replaced it. */
  | "superseded"
  | "failed";

export class SignInFailedError extends Error {
  override readonly name = "SignInFailedError";
  readonly reason: SignInFailure;

  constructor(reason: SignInFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

interface SignInDraft {
  readonly state: string;
  readonly redirectUrl: string;
  readonly clientName: string;
  client?: StoredOAuthClientInformation;
  discovery?: OAuthDiscoveryState;
  verifier?: string;
  authorizationUrl?: URL;
  tokens?: StoredOAuthTokens;
}

const providerFor = (draft: SignInDraft): OAuthClientProvider => ({
  redirectUrl: draft.redirectUrl,
  clientMetadata: {
    client_name: draft.clientName,
    redirect_uris: [draft.redirectUrl],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  },
  sdkLogger: {},
  state: () => draft.state,
  clientInformation: () => draft.client,
  saveClientInformation: (client) => {
    draft.client = client;
  },
  // Always absent: a kept token would skip the browser step that this starts.
  tokens: () => undefined,
  saveTokens: (tokens) => {
    draft.tokens = tokens;
  },
  redirectToAuthorization: (url) => {
    draft.authorizationUrl = url;
  },
  saveCodeVerifier: (verifier) => {
    draft.verifier = verifier;
  },
  codeVerifier: () => {
    if (draft.verifier === undefined) {
      throw new SignInFailedError("superseded", "No sign-in is in progress.");
    }
    return draft.verifier;
  },
  discoveryState: () => draft.discovery,
  saveDiscoveryState: (discovery) => {
    draft.discovery = discovery;
  },
});

/** Starts a sign-in and returns the page the user approves it on. Replaces an unfinished one. */
export async function beginSignIn(input: {
  readonly host: string;
  readonly credentials: CredentialStore;
  /** Where the Host sends the browser back: `https:`, or `http:` on this machine's loopback. */
  readonly redirectUrl: string;
  readonly clientName: string;
}): Promise<URL> {
  const draft: SignInDraft = {
    state: NodeCrypto.randomBytes(32).toString("base64url"),
    redirectUrl: input.redirectUrl,
    clientName: input.clientName,
  };
  await auth(providerFor(draft), { serverUrl: input.host, fetchFn: briefHostFetch(input.host) });
  const { authorizationUrl, client, verifier, discovery } = draft;
  if (
    client === undefined ||
    verifier === undefined ||
    // The user's browser is sent there next, so it has to be the Host the user named.
    authorizationUrl?.origin !== new URL(input.host).origin
  ) {
    throw new SignInFailedError("failed", "The Host did not offer a sign-in page.");
  }
  const saved = await input.credentials.loadCredentials();
  await input.credentials.saveCredentials({
    ...saved,
    pending: {
      state: draft.state,
      verifier,
      redirectUrl: input.redirectUrl,
      client,
      ...(discovery === undefined ? {} : { discovery }),
    },
  });
  return authorizationUrl;
}

/** Ends a sign-in at the Host too, so a copy of its token is worth nothing. */
export async function endSignIn(
  host: string,
  { accessToken }: Pick<HostSignIn, "accessToken">,
): Promise<void> {
  const fetchFn = briefHostFetch(host);
  const { authorizationServerMetadata } = await discoverOAuthServerInfo(host, { fetchFn });
  const metadata = authorizationServerMetadata ?? {};
  const endpoint = "revocation_endpoint" in metadata ? metadata.revocation_endpoint : undefined;
  if (typeof endpoint !== "string") throw new Error("The Host offers no way to end a sign-in.");
  const response = await fetchFn(endpoint, {
    method: "POST",
    body: new URLSearchParams({ token: accessToken }),
  });
  if (!response.ok) throw new Error(`The Host did not end the sign-in (${response.status}).`);
}

/** The most a sign-in lets a task do. Its scopes do not tell Supervised from the modes above. */
async function approvedMode(
  host: string,
  accessToken: string,
  fetchFn: FetchLike,
): Promise<string> {
  const client = new Client(
    { name: "t3-host-gateway", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" }, logger: {} },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(host), {
        authProvider: { token: async () => accessToken },
        fetch: fetchFn,
      }),
    );
    const tool = "orchestrator_capabilities";
    const { structuredContent } = await client.callTool({ name: tool, arguments: {} });
    return new ToolResult(tool, structuredContent).string("runtimeMode");
  } finally {
    await client.close();
  }
}

/** Finishes a sign-in with the URL the Host sent the browser back to. */
export async function completeSignIn(input: {
  readonly host: string;
  readonly credentials: CredentialStore;
  readonly callbackUrl: string | URL;
}): Promise<void> {
  const pending = (await input.credentials.loadCredentials())?.pending;
  const callback = new URL(input.callbackUrl).searchParams;
  // The SDK leaves `state` to its caller. Without this check a forged callback signs in for the user.
  if (pending === undefined || callback.get("state") !== pending.state) {
    throw new SignInFailedError(
      "superseded",
      "This sign-in was not started here, or a newer one replaced it.",
    );
  }
  const code = callback.get("code");
  if (code === null) {
    const reason = callback.get("error") ?? "no reason given";
    throw new SignInFailedError("denied", `The Host did not grant access (${reason}).`);
  }
  const draft: SignInDraft = {
    state: pending.state,
    redirectUrl: pending.redirectUrl,
    clientName: "",
    client: pending.client,
    verifier: pending.verifier,
    ...(pending.discovery === undefined ? {} : { discovery: pending.discovery }),
  };
  const iss = callback.get("iss");
  const fetchFn = briefHostFetch(input.host);
  await auth(providerFor(draft), {
    serverUrl: input.host,
    fetchFn,
    authorizationCode: code,
    ...(iss === null ? {} : { iss }),
  });
  if (draft.tokens === undefined) {
    throw new SignInFailedError("failed", "The Host returned no access token.");
  }
  const { access_token: accessToken, expires_in: lifetime, scope } = draft.tokens;
  try {
    // The Host's page lets the user pick any level, and a sign-in keeps the one it was given.
    const readOnly = scope !== undefined && !scope.split(" ").includes("orchestration:operate");
    const mode = readOnly ? "read-only" : await approvedMode(input.host, accessToken, fetchFn);
    if (mode !== "approval-required") {
      throw new SignInFailedError(
        "wrong_access",
        `It was approved as ${mode}. Sign in again and pick Supervised.`,
      );
    }
  } catch (error) {
    await endSignIn(input.host, { accessToken }).catch(() => undefined);
    throw error;
  }
  await input.credentials.saveCredentials({
    signIn: {
      id: NodeCrypto.randomUUID(),
      accessToken,
      ...(lifetime === undefined ? {} : { expiresAt: Date.now() + lifetime * 1000 }),
    },
  });
}

/** Sends the saved token and never starts a sign-in: only a person can finish one. */
export const savedToken = (credentials: CredentialStore): AuthProvider => ({
  token: async () => (await credentials.loadCredentials())?.signIn?.accessToken,
});
