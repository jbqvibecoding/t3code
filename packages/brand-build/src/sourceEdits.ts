import type { Brand } from "./brand.ts";

export interface SourceEdit {
  readonly file: string;
  /** Must be in the file exactly once. Without it, `put` is the whole new file. */
  readonly find?: string;
  readonly put: string;
}

/** Programs that put the name in a header take plain letters only. */
const plainLetters = ({ name, id }: Brand) => (/^[\x20-\x7e]+$/.test(name) ? name : id);

/**
 * What a new name alone does not settle, in T3 Code's own words: this runs before the renaming.
 * An edit that no longer fits stops the build, so that a T3 Code update cannot bring T3 back.
 */
export function sourceEdits(brand: Brand): ReadonlyArray<SourceEdit> {
  const { name, website, downloads } = brand;
  return [
    ...asksNobodyElse(website, downloads),
    ...marks(name),
    ...firstChoices(),
    ...packaging(brand),
  ];
}

/** T3's own servers, its GitHub releases, and npm, where the new command name is a stranger's. */
const asksNobodyElse = (website: string, downloads: string): ReadonlyArray<SourceEdit> => [
  {
    file: "apps/server/src/cloud/npmRelease.ts",
    find: "return yield* Cache.get(cache, spec);",
    put: "return null;",
  },
  {
    file: "apps/server/src/environment/ServerEnvironment.ts",
    find: "      npmReleaseLookup: true,\n",
    put: "",
  },
  {
    file: "packages/shared/src/cliRelease.ts",
    find: "= `https://github.com/${CLI_RELEASE_REPOSITORY}/releases`;",
    put: `= "${website}";`,
  },
  {
    file: "packages/shared/src/cliRelease.ts",
    find: "= `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;",
    put: `= "${downloads}";`,
  },
  {
    file: "packages/shared/src/cliRelease.ts",
    find: "`https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`",
    put: `\`${downloads}/releases.json?page=\${page}\``,
  },
  {
    file: "apps/web/src/components/desktopUpdate.logic.ts",
    find: "return `https://github.com/${releaseRepository}/releases`;",
    put: `return "${website}";`,
  },
  {
    file: "apps/web/src/components/desktopUpdate.logic.ts",
    find: "`${desktopReleaseRepositoryUrl(repository)}/tag/v${encodeURIComponent(normalizedVersion)}`",
    put: "desktopReleaseRepositoryUrl(repository)",
  },
  {
    file: "apps/server/src/telemetry/AnalyticsService.ts",
    find: '"phc_XOWci4oZP4VvLiEyrFqkFjP4CZn55mjYYBMREK5Wd6m"',
    put: '""',
  },
  // Asks for a star on GitHub.
  {
    file: "apps/web/src/components/GitHubStarPrompt.tsx",
    put: `import type { EnvironmentId } from "@t3tools/contracts";

export const recordPromptSent = async (_environmentId: EnvironmentId): Promise<void> => {};
export const startGitHubStarPromptSync = (): (() => void) => () => {};
`,
  },
  // Points to T3 Connect.
  {
    file: "packages/client-runtime/src/webhookAddress.ts",
    find: 'note: resolve(msg("Link this environment to T3 Connect for a public URL.")),',
    put: "note: null,",
  },
  {
    file: "packages/client-runtime/src/webhookAddress.ts",
    find: `note: isLocalLoopbackHost(url.hostname)
      ? resolve(msg("Only this computer can call this address. Link T3 Connect for a public URL."))
      : resolve(
          msg(
            "Works wherever this environment's address is reachable, for example over Tailscale or your own proxy. Link T3 Connect for a public URL.",
          ),
        ),`,
    put: "note: null,",
  },
  // Has an agent write a bug report for T3.
  { file: "apps/server/src/binCli.ts", find: "      triageCommand,\n", put: "" },
  {
    file: "apps/web/src/lib/bootError.ts",
    find: `    element("div", {}, [
      element("p", {
        textContent:
          "Run this on the computer that runs T3 Code. Your agent can check the local logs and help you file a bug report.",
      }),
      element("div", { id: "boot-error-command" }, [command, copyCommand]),
    ]),
`,
    put: "",
  },
  {
    file: "apps/web/src/lib/bootError.ts",
    find: '"File a bug report on GitHub"',
    put: '"Get help"',
  },
];

const marks = (name: string): ReadonlyArray<SourceEdit> => [
  {
    file: "apps/web/src/components/T3Wordmark.tsx",
    put: 'export { MessageSquareIcon as T3Wordmark } from "lucide-react";\n',
  },
  {
    file: "apps/web/src/components/sidebar/SidebarChrome.tsx",
    find: '      <T3Wordmark aria-label="T3" className="h-[1cap] w-auto shrink-0" />\n',
    put: "",
  },
  {
    file: "apps/web/src/components/sidebar/SidebarChrome.tsx",
    find: `          onBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Code"}
`,
    put: `          onBackdrop ? "text-white" : "text-foreground",
        )}
      >
        ${name}
`,
  },
  {
    file: "apps/web/src/components/ui/standalone-page.tsx",
    find: '          <T3Wordmark className="h-3 w-auto shrink-0 text-foreground" aria-hidden />\n',
    put: "",
  },
  {
    file: "apps/web/src/components/ui/standalone-page.tsx",
    find: '<span className="text-lg font-medium tracking-tight">Code</span>',
    put: `<span className="text-lg font-medium tracking-tight text-foreground">${name}</span>`,
  },
  {
    file: "apps/server/src/provider/CodexAuthCallbackPage.ts",
    find: "<strong>T3</strong> Code",
    put: `<strong>${name}</strong>`,
  },
  // T3 Code calls every build Beta. The web app leaves out the label "Latest".
  {
    file: "apps/desktop/src/app/DesktopEnvironment.ts",
    find: "displayName: `${APP_BASE_NAME} (${stageLabel})`,",
    put: "displayName: APP_BASE_NAME,",
  },
  {
    file: "apps/web/src/branding.logic.ts",
    find: '(input.development ? "Dev" : "Beta")',
    put: '(input.development ? "Dev" : "Latest")',
  },
  {
    file: "apps/desktop/package.json",
    find: '"productName": "T3 Code (Beta)"',
    put: `"productName": "${name}"`,
  },
];

/** What a new user starts with: agents ask before they change anything, in the computer's language. */
const firstChoices = (): ReadonlyArray<SourceEdit> => [
  {
    file: "packages/contracts/src/providerPolicy.ts",
    find: 'DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";',
    put: 'DEFAULT_RUNTIME_MODE: RuntimeMode = "approval-required";',
  },
  {
    file: "apps/web/src/types.ts",
    find: 'DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";',
    put: 'DEFAULT_RUNTIME_MODE: RuntimeMode = "approval-required";',
  },
  {
    file: "packages/contracts/src/settings.ts",
    find: 'language: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("en"))),',
    put: 'language: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("system"))),',
  },
];

function packaging(brand: Brand): ReadonlyArray<SourceEdit> {
  const { name, id, publisher, appId, website, help, downloads } = brand;
  const about = `${name} lets your agent hand tasks to this computer.`;
  return [
    {
      file: "apps/server/src/provider/CodexProvider.ts",
      find: 'const CODEX_CLIENT_NAME = "T3 Code";',
      put: `const CODEX_CLIENT_NAME = "${plainLetters(brand)}";`,
    },
    // How T3 Code patches its libraries, which only the packing needs.
    {
      file: "scripts/build-desktop-artifact.ts",
      find: "export const DESKTOP_FILE_EXCLUSIONS = [\n",
      put: `export const DESKTOP_FILE_EXCLUSIONS = [
  "!patches/**/*",
  "!pnpm-workspace.yaml",
`,
    },
    {
      file: "scripts/build-desktop-artifact.ts",
      find: "export const WINDOWS_SERVER_ASAR_IGNORE_GLOBS = [\n",
      put: `export const WINDOWS_SERVER_ASAR_IGNORE_GLOBS = [
  "patches",
  "patches/**",
  "pnpm-workspace.yaml",
`,
    },
    // Signing would ask for the sign-in that T3 Code has on a Mac, which is not part of this app.
    {
      file: "scripts/build-desktop-artifact.ts",
      find: `  const configuredMacPasskeySigning =
    options.platform === "mac" && options.signed
      ? `,
      put: `  const configuredMacPasskeySigning =
    false
      ? `,
    },
    // Most places that serve files answer for one range at a time.
    {
      file: "scripts/build-desktop-artifact.ts",
      find: "const publishConfig = yield* resolveGitHubPublishConfig(updateChannel);",
      put: `const publishConfig = mockUpdates
      ? undefined
      : { provider: "generic", url: "${downloads}", useMultipleRangeRequest: false };`,
    },
    {
      file: "scripts/build-desktop-artifact.ts",
      find: '"T3 Code is an open-source desktop app for coding agents. Work with your existing agent subscriptions, review code changes, and run commands in your projects. Connect from desktop, web, or mobile to continue working remotely."',
      put: `"${about}"`,
    },
    {
      file: "scripts/build-desktop-artifact.ts",
      find: 'synopsis: "Desktop GUI for coding agents"',
      put: `synopsis: "${name}"`,
    },
    {
      file: "apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml",
      put: `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${appId}</id>
  <metadata_license>CC0-1.0</metadata_license>
  <project_license>MIT</project_license>
  <name>${name}</name>
  <summary>Hands tasks from your agent to this computer</summary>
  <developer id="${appId.replace(/\.[^.]+$/, "")}">
    <name>${publisher.replaceAll("&", "&amp;")}</name>
  </developer>
  <description>
    <p>${about}</p>
  </description>
  <launchable type="desktop-id">${id}.desktop</launchable>
  <icon type="stock">${id}</icon>
  <provides>
    <binary>${id}</binary>
  </provides>
  <url type="homepage">${website}</url>
  <url type="help">${help}</url>
</component>
`,
    },
    // T3 Code's license asks for its notice in every copy.
    {
      file: "third-party-licenses.config.json",
      find: '{\n  "customNotices": [\n',
      put: `{
  "customNotices": [
    {
      "bundles": ["desktop", "web"],
      "license": "MIT",
      "name": "T3 Code",
      "sourceUrl": "https://github.com/pingdotgg/t3code",
      "noticeFile": "LICENSE"
    },
`,
    },
  ];
}

export function applyEdit(edit: SourceEdit, code: string): string {
  if (edit.find === undefined) return edit.put;
  const found = code.split(edit.find).length - 1;
  if (found !== 1) {
    throw new Error(
      `${edit.file} has this ${found} times instead of once. Bring the edit in sourceEdits.ts up to date:\n${edit.find}`,
    );
  }
  return code.replace(edit.find, () => edit.put);
}
