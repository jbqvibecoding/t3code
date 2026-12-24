import { DesktopBackgroundStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopBackground from "../../app/DesktopBackground.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getState = makeIpcMethod({
  channel: IpcChannels.BACKGROUND_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopBackgroundStateSchema,
  handler: Effect.fn("desktop.ipc.background.getState")(function* () {
    return yield* (yield* DesktopBackground.DesktopBackground).state;
  }),
});

export const setKeepRunning = makeIpcMethod({
  channel: IpcChannels.BACKGROUND_SET_KEEP_RUNNING_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopBackgroundStateSchema,
  handler: Effect.fn("desktop.ipc.background.setKeepRunning")(function* (enable) {
    return yield* (yield* DesktopBackground.DesktopBackground).setKeepRunning(enable);
  }),
});

export const setOpenAtLogin = makeIpcMethod({
  channel: IpcChannels.BACKGROUND_SET_OPEN_AT_LOGIN_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopBackgroundStateSchema,
  handler: Effect.fn("desktop.ipc.background.setOpenAtLogin")(function* (enable) {
    return yield* (yield* DesktopBackground.DesktopBackground).setOpenAtLogin(enable);
  }),
});
