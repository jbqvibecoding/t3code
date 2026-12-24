import type { DesktopBackgroundState } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { msg } from "gt-i18n";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLoginItem from "./DesktopLoginItem.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";

const { logWarning } = makeComponentLogger("desktop-background");

export class DesktopBackgroundError extends Schema.TaggedError<DesktopBackgroundError>()(
  "DesktopBackgroundError",
  { enable: Schema.Boolean, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not turn staying on in the background ${this.enable ? "on" : "off"}.`;
  }
}

/** Keeps the computer in reach of the user's agent while no window is open. */
export class DesktopBackground extends Context.Service<
  DesktopBackground,
  {
    /** Leaves a build that belongs to no agent as it is. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    readonly state: Effect.Effect<DesktopBackgroundState>;
    readonly setKeepRunning: (
      enable: boolean,
    ) => Effect.Effect<DesktopBackgroundState, DesktopBackgroundError>;
    readonly setOpenAtLogin: (
      enable: boolean,
    ) => Effect.Effect<DesktopBackgroundState, DesktopLoginItem.DesktopLoginItemError>;
  }
>()("@t3tools/desktop/app/DesktopBackground") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const fileSystem = yield* FileSystem.FileSystem;
  const loginItem = yield* DesktopLoginItem.DesktopLoginItem;
  const assets = yield* DesktopAssets.DesktopAssets;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronTray = yield* ElectronTray.ElectronTray;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  // On until the user turns it off, which leaves this file.
  const turnedOff = environment.path.join(environment.stateDir, "background-turned-off");
  const keepRunning = fileSystem.exists(turnedOff).pipe(
    Effect.map((off) => !off),
    Effect.orElseSucceed(() => true),
  );
  const state = Effect.all({ keepRunning, openAtLogin: loginItem.enabled });

  const openWindow = desktopWindow.activate.pipe(
    Effect.catch((error) => logWarning("could not open the window", { error })),
  );
  const openWindowIfNone = Effect.gen(function* () {
    if (Option.isNone(yield* electronWindow.main)) yield* openWindow;
  });

  const showTray = Effect.gen(function* () {
    const { ico, png } = yield* assets.iconPaths;
    const icon = environment.platform === "win32" ? ico : png;
    if (Option.isNone(icon)) return yield* logWarning("no icon for the tray");
    yield* electronTray.show({
      iconPath: icon.value,
      tooltip: environment.displayName,
      menu: [
        {
          label: m(msg`Open ${{ appName: environment.displayName }}`),
          click: () => void runFork(openWindow),
        },
        { type: "separator" },
        {
          label: m(msg`Quit ${{ appName: environment.displayName }}`),
          click: () => void runFork(electronApp.quit),
        },
      ],
      onClick: () => void runFork(openWindow),
    });
  }).pipe(Effect.catch((error) => logWarning("could not show the tray icon", { error })));

  const apply = Effect.gen(function* () {
    const stays = yield* keepRunning;
    yield* Ref.set(desktopState.staysWithoutWindow, Option.some(stays));
    yield* stays ? showTray : electronTray.hide;
  });

  return DesktopBackground.of({
    start: Effect.gen(function* () {
      if (!environment.belongsToAgent) return;
      const hidden = (yield* keepRunning) && (yield* loginItem.openedAtLogin);
      yield* Ref.set(desktopState.windowHeldBack, hidden);
      yield* apply;
      yield* Effect.addFinalizer(() => electronTray.hide);
      yield* Effect.sync(() => onLocaleChange(() => runFork(apply)));
      yield* loginItem.enableOnFirstLaunch;
      yield* electronApp.on("window-all-closed", () => {
        runFork(Ref.set(desktopState.windowHeldBack, true));
      });
      // Starting the app again, or opening a link in it, is how the user gets the window back.
      yield* electronApp.on("second-instance", (_event: unknown, argv: readonly string[]) => {
        if (!argv.includes(DesktopLoginItem.OPENED_AT_LOGIN_ARGUMENT)) runFork(openWindowIfNone);
      });
      yield* electronApp.on("open-url", () => void runFork(openWindowIfNone));
    }).pipe(Effect.withSpan("DesktopBackground.start")),
    state,
    setKeepRunning: Effect.fn("DesktopBackground.setKeepRunning")(function* (enable) {
      yield* (
        enable
          ? fileSystem.remove(turnedOff, { force: true })
          : fileSystem.writeFileString(turnedOff, "")
      ).pipe(Effect.mapError((cause) => new DesktopBackgroundError({ enable, cause })));
      yield* apply;
      return yield* state;
    }),
    setOpenAtLogin: Effect.fn("DesktopBackground.setOpenAtLogin")(function* (enable) {
      yield* loginItem.set(enable);
      return yield* state;
    }),
  });
});

export const layer = Layer.effect(DesktopBackground, make);
