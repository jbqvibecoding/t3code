# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and T3 Connect change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Agent link

A build that belongs to somebody's own agent (`T3CODE_AGENT_LINK_URL` names its service) takes work
from it. [`agentLink`](../../apps/server/src/agentLink/AgentLink.ts) keeps one WebSocket open to
[the service](../../packages/host-gateway/README.md), which sends its HTTP requests back over that,
so the computer needs neither an address nor an open port. To this server the agent is a peer link in
supervised mode, listed and revoked in Sharing & access.

- **The service is not trusted with the computer.** Its requests end at
  [`AgentLinkGate`](../../apps/server/src/agentLink/AgentLinkGate.ts), never at this server's router,
  and the gate keeps the `/mcp` token to itself. It names each tool and argument that it lets
  through, so what T3 Code adds later stays closed until somebody opens it there.
- **Reads are fenced as well.** `linkOrigin` only stops changes. The gate also hides the user's own
  threads, and [`AgentLinkTools`](../../apps/server/src/agentLink/AgentLinkTools.ts) takes most of
  T3 Code's own tools away from the threads that the agent starts: Claude may call those without
  asking anyone, so a task could otherwise read everything back by just asking for it.
- **Whatever a provider does without asking is off.** `mustAsk` in the provider session marks a
  thread that came over a limited link. Codex then cannot open pictures with `view_image` or type
  into a program that somebody approved. Claude loses its background subagents, which outlive the
  turn: nobody is asked for them, and all their requests are denied. A provider that gains such a
  feature needs the same decision.
- **A phone shows all of a request, or can only decline it.** An approval's own words can be a
  summary: Claude puts 400 characters of a tool's arguments in them, and Codex none.
  [`waitingRequests`](../../apps/server/src/agentLink/waitingRequests.ts) therefore shows the tool
  call itself, and offers no approval unless it finds exactly the one that is asked about.
- **What a task made is untrusted wherever it goes.** Files leave the computer only from the folder
  that the task got for itself, never through a link in it. The service hands each one on as an
  attachment in a sandbox: a web page that a task wrote would otherwise run on the origin whose
  cookie can approve.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
