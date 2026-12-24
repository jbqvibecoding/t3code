// oxlint-disable effecttsgo/node-builtin-import -- FileSystem does not tell a link from what it leads to.
import * as NodeFSP from "node:fs/promises";

import type { ThreadId } from "@t3tools/contracts";
import type { TaskFile, TaskFiles } from "@t3tools/host-gateway/fileApi";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpServerResponse } from "effect/http";

import {
  openMediaFile,
  realPathWithoutNativeResolver,
  streamMediaFile,
} from "../assets/MediaFile.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

const MAX_FILES = 500;
const MAX_FOLDERS = 1_000;

/** Folders that tools fill, with much that nobody asked for. */
const isTooling = (name: string) =>
  name.startsWith(".") || ["node_modules", "venv", "__pycache__"].includes(name);

/** The folder that T3 Code made for this task. Null once its thread works anywhere else. */
const folderOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const recorded = (yield* threads.getThreadShell(threadId))?.worktreePath;
  if (recorded == null) return null;
  const root = yield* realPathWithoutNativeResolver(scratchFolderRoot(baseDir, path));
  const folder = yield* realPathWithoutNativeResolver(recorded);
  const isOwn = root && folder && path.relative(root, path.dirname(folder)) === "";
  return isOwn ? folder : null;
});

async function filesIn(root: string, path: Path.Path): Promise<TaskFiles> {
  const files: Array<TaskFile> = [];
  // Grows on the way, so that the ones at the top are there when there are too many.
  const folders = [root];
  for (const folder of folders) {
    // The agent may still be at work, so any of this can be gone by the time it is read.
    const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      // A link is neither, wherever it leads.
      if (entry.isDirectory() && !isTooling(entry.name)) folders.push(full);
      if (!entry.isFile()) continue;
      if (files.length === MAX_FILES || folders.length > MAX_FOLDERS) {
        return { files, isCut: true };
      }
      const info = await NodeFSP.lstat(full).catch(() => undefined);
      if (info === undefined) continue;
      files.push({
        path: path.relative(root, full).split(path.sep).join("/"),
        size: info.size,
        modifiedAt: info.mtime.toISOString(),
      });
    }
  }
  return { files, isCut: false };
}

export const listTaskFiles = Effect.fn("taskFiles.list")(function* (threadId: ThreadId) {
  const path = yield* Path.Path;
  const folder = yield* folderOf(threadId);
  if (folder === null) return { files: [], isCut: false };
  const { files, isCut } = yield* Effect.promise(() => filesIn(folder, path));
  return { files: files.toSorted((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)), isCut };
});

/** One file of a task. Undefined for anything outside its folder, also where a link leads there. */
export const sendTaskFile = Effect.fn("taskFiles.send")(function* (
  threadId: ThreadId,
  name: string,
) {
  const path = yield* Path.Path;
  const folder = yield* folderOf(threadId);
  if (folder === null) return undefined;
  const named = path.resolve(folder, name);
  // Before anything looks there: on Windows, that would sign the user in to a network path's host.
  if (!isWithinRoot(path, named, folder)) return undefined;
  const real = yield* realPathWithoutNativeResolver(named);
  if (real === null || !isWithinRoot(path, real, folder)) return undefined;
  const file = yield* openMediaFile(real).pipe(Effect.orElseSucceed(() => null));
  if (file === null) return undefined;
  const { size } = file.info;
  return HttpServerResponse.stream(streamMediaFile(file, 0n, size) ?? Stream.empty, {
    contentLength: Number(size),
    contentType: "application/octet-stream",
  });
});
