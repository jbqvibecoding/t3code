import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { escapeDesktopEntryExecArgument } from "./DesktopLinuxUrlHandler.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const { logWarning } = makeComponentLogger("desktop-login-item");

/** Passed when Windows or Linux opens the app at sign-in. macOS tells the app itself. */
export const OPENED_AT_LOGIN_ARGUMENT = "--opened-at-login";

export class DesktopLoginItemError extends Schema.TaggedError<DesktopLoginItemError>()(
  "DesktopLoginItemError",
  { enable: Schema.Boolean, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not turn opening at sign-in ${this.enable ? "on" : "off"}.`;
  }
}

/** Whether the system opens the app when the user signs in. The system keeps the record. */
export class DesktopLoginItem extends Context.Service<
  DesktopLoginItem,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly set: (enable: boolean) => Effect.Effect<void, DesktopLoginItemError>;
    /** Turns it on the first time the app runs. What the user chooses later stays. */
    readonly enableOnFirstLaunch: Effect.Effect<void>;
    readonly openedAtLogin: Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/app/DesktopLoginItem") {}

// Desktops may turn an entry off by marking it instead of removing it.
const AUTOSTART_TURNED_OFF = /^(?:Hidden=true|X-GNOME-Autostart-enabled=false)$/mu;

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const { path, platform } = environment;
  // None for a build run from source: the system would open plain Electron.
  const program = Option.firstSomeOf([
    environment.desktopLauncherPath,
    environment.appImagePath,
    environment.isPackaged ? Option.some(process.execPath) : Option.none<string>(),
  ]);
  const firstLaunchMarker = path.join(environment.stateDir, "login-item-first-launch");
  const autostartDirectory = path.join(environment.appDataDirectory, "autostart");
  const autostartPath = path.join(autostartDirectory, environment.linuxDesktopEntryName);
  const autostartEntry = (target: string) =>
    [
      "[Desktop Entry]",
      "Type=Application",
      `Name=${environment.displayName}`,
      `Exec=${escapeDesktopEntryExecArgument(target)} ${OPENED_AT_LOGIN_ARGUMENT}`,
      "Terminal=false",
      "StartupNotify=false",
      "",
    ].join("\n");

  const enabled = Effect.gen(function* () {
    if (Option.isNone(program)) return false;
    if (platform === "linux") {
      const entry = yield* fileSystem.readFileString(autostartPath).pipe(Effect.option);
      return Option.exists(entry, (content) => !AUTOSTART_TURNED_OFF.test(content));
    }
    const settings = Electron.app.getLoginItemSettings();
    return platform === "win32" ? settings.executableWillLaunchAtLogin : settings.openAtLogin;
  });

  const set = Effect.fn("DesktopLoginItem.set")(
    function* (enable: boolean) {
      if (Option.isNone(program)) return;
      if (platform !== "linux") {
        Electron.app.setLoginItemSettings({
          openAtLogin: enable,
          ...(platform === "win32" ? { args: [OPENED_AT_LOGIN_ARGUMENT] } : {}),
        });
        return;
      }
      if (!enable) return yield* fileSystem.remove(autostartPath, { force: true });
      yield* fileSystem.makeDirectory(autostartDirectory, { recursive: true });
      yield* fileSystem.writeFileString(autostartPath, autostartEntry(program.value));
    },
    (effect, enable) =>
      Effect.catchCause(effect, (cause) => new DesktopLoginItemError({ enable, cause })),
  );

  return DesktopLoginItem.of({
    enabled,
    set,
    enableOnFirstLaunch: Effect.gen(function* () {
      if (Option.isNone(program)) return;
      if (!(yield* fileSystem.exists(firstLaunchMarker))) {
        // First, so that a failure cannot turn it on again at every launch.
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(firstLaunchMarker, "");
        return yield* set(true);
      }
      // An AppImage keeps no fixed place: point the entry at where it runs now.
      if (platform === "linux" && (yield* enabled)) yield* set(true);
    }).pipe(
      Effect.catch((error) => logWarning("could not set up opening at sign-in", { error })),
      Effect.withSpan("DesktopLoginItem.enableOnFirstLaunch"),
    ),
    openedAtLogin: Effect.gen(function* () {
      return platform === "darwin"
        ? Electron.app.getLoginItemSettings().wasOpenedAtLogin
        : (yield* HostProcess.Arguments).includes(OPENED_AT_LOGIN_ARGUMENT);
    }),
  });
});

export const layer = Layer.effect(DesktopLoginItem, make);
