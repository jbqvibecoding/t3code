import type { DesktopBackgroundState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";

export const desktopBackgroundBridge = () =>
  typeof window === "undefined" ? undefined : window.desktopBridge?.background;

/** Null in a browser and in a desktop app that cannot do this. */
export const desktopBackgroundAtom = Atom.make(
  Effect.promise(async (): Promise<DesktopBackgroundState | null> => {
    return (await desktopBackgroundBridge()?.getState()) ?? null;
  }),
).pipe(
  // The user can change it in the system's own settings meanwhile.
  Atom.swr({ staleTime: 0, revalidateOnMount: true }),
  Atom.withLabel("desktop:background"),
);

export const refreshDesktopBackground = () => appAtomRegistry.refresh(desktopBackgroundAtom);
