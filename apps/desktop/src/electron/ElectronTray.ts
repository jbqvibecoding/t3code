import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

export interface ElectronTrayInput {
  readonly iconPath: string;
  readonly tooltip: string;
  readonly menu: ReadonlyArray<Electron.MenuItemConstructorOptions>;
  /** Not on macOS, where a click opens the menu. */
  readonly onClick: () => void;
}

export class ElectronTrayError extends Schema.TaggedError<ElectronTrayError>()(
  "ElectronTrayError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not show the tray icon.";
  }
}

export class ElectronTray extends Context.Service<
  ElectronTray,
  {
    /** Shows the app's icon in the tray, or in the menu bar on macOS, or updates the one shown. */
    readonly show: (input: ElectronTrayInput) => Effect.Effect<void, ElectronTrayError>;
    readonly hide: Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronTray") {}

const MENU_BAR_ICON_SIZE = 18;

function trayImage(iconPath: string, platform: NodeJS.Platform): Electron.NativeImage | string {
  // Windows picks the size that fits its scaling from an .ico itself.
  if (platform === "win32") return iconPath;
  const icon = Electron.nativeImage.createFromPath(iconPath);
  if (platform !== "darwin") return icon.resize({ width: 64, height: 64 });
  const image = Electron.nativeImage.createEmpty();
  for (const scaleFactor of [1, 2]) {
    const size = MENU_BAR_ICON_SIZE * scaleFactor;
    const buffer = icon.resize({ width: size, height: size, quality: "best" }).toPNG();
    image.addRepresentation({ scaleFactor, width: size, height: size, buffer });
  }
  return image;
}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  // The icon disappears once nothing refers to it.
  let tray: Electron.Tray | null = null;
  return ElectronTray.of({
    show: Effect.fn("ElectronTray.show")((input) =>
      Effect.try({
        try: () => {
          if (tray === null) {
            tray = new Electron.Tray(trayImage(input.iconPath, platform));
            if (platform !== "darwin") tray.on("click", input.onClick);
          }
          tray.setToolTip(input.tooltip);
          tray.setContextMenu(Electron.Menu.buildFromTemplate([...input.menu]));
        },
        catch: (cause) => new ElectronTrayError({ cause }),
      }),
    ),
    hide: Effect.sync(() => {
      tray?.destroy();
      tray = null;
    }),
  });
});

export const layer = Layer.effect(ElectronTray, make);
