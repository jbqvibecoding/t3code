import * as NodeCrypto from "node:crypto";

import {
  auth,
  type AuthProvider,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";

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

/** Keyed by the Host's MCP URL. The access token starts work on that machine: encrypt it at rest. */
export interface CredentialStore {
  readonly loadCredentials: (host: string) => Promise<HostCredentials | undefined>;
  readonly saveCredentials: (host: string, credentials: HostCredentials) => Promise<void>;
}

export class SignInFailedError extends Error {
  override readonly name = "SignInFailedError";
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
    if (draft.verifier === undefined) throw new SignInFailedError("No sign-in is in progress.");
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
  await auth(providerFor(draft), { serverUrl: input.host });
  const { authorizationUrl, client, verifier, discovery } = draft;
  if (authorizationUrl === undefined || client === undefined || verifier === undefined) {
    throw new SignInFailedError("The Host did not offer a sign-in page.");
  }
  const saved = await input.credentials.loadCredentials(input.host);
  await input.credentials.saveCredentials(input.host, {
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

/** Finishes a sign-in with the URL the Host sent the browser back to. */
export async function completeSignIn(input: {
  readonly host: string;
  readonly credentials: CredentialStore;
  readonly callbackUrl: string | URL;
}): Promise<void> {
  const pending = (await input.credentials.loadCredentials(input.host))?.pending;
  const callback = new URL(input.callbackUrl).searchParams;
  // The SDK leaves `state` to its caller. Without this check a forged callback signs in for the user.
  if (pending === undefined || callback.get("state") !== pending.state) {
    throw new SignInFailedError("This sign-in was not started here, or a newer one replaced it.");
  }
  const code = callback.get("code");
  if (code === null) {
    throw new SignInFailedError(
      `The Host did not grant access (${callback.get("error") ?? "no reason given"}).`,
    );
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
  await auth(providerFor(draft), {
    serverUrl: input.host,
    authorizationCode: code,
    ...(iss === null ? {} : { iss }),
  });
  if (draft.tokens === undefined) throw new SignInFailedError("The Host returned no access token.");
  const { access_token: accessToken, expires_in: lifetime, scope } = draft.tokens;
  // The Host's page offers "Read only" first, and a sign-in cannot be raised later.
  if (scope !== undefined && !scope.split(" ").includes("orchestration:operate")) {
    throw new SignInFailedError(
      "It was approved as Read only, which cannot start tasks. Sign in again and pick Supervised.",
    );
  }
  await input.credentials.saveCredentials(input.host, {
    signIn: {
      id: NodeCrypto.randomUUID(),
      accessToken,
      ...(lifetime === undefined ? {} : { expiresAt: Date.now() + lifetime * 1000 }),
    },
  });
}

/** Sends the saved token and never starts a sign-in: only a person can finish one. */
export const savedToken = (host: string, credentials: CredentialStore): AuthProvider => ({
  token: async () => (await credentials.loadCredentials(host))?.signIn?.accessToken,
});
