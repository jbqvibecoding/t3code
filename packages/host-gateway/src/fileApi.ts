/**
 * How the agent's service gets at the files that a task made. A computer gives out only what lies
 * in the folder that the task got for itself.
 */

/** Where the computer answers. Both take a POST with JSON. */
export const FILE_PATHS = { list: "/files", read: "/file" } as const;

export interface TaskFile {
  /** Below the task's folder, with `/` between its parts on every system. */
  readonly path: string;
  /** In bytes. */
  readonly size: number;
  /** ISO time. */
  readonly modifiedAt: string;
}

export interface TaskFiles {
  /** Newest first. Without links, and without the folders that tools fill, such as `.git`. */
  readonly files: ReadonlyArray<TaskFile>;
  /** There are more of them than these. */
  readonly isCut: boolean;
}
