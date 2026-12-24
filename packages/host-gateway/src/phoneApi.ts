import type { TaskFiles } from "./fileApi.ts";

/**
 * What a phone's page and the computer say to each other. The computer checks the phone and each
 * of its answers itself; the service in between passes both on and keeps neither.
 */

/** Where the computer answers. All of them take a POST with JSON. */
export const PHONE_PATHS = {
  pair: "/phone/pair",
  task: "/phone/task",
  approval: "/phone/approval",
  secret: "/phone/secret",
  file: "/phone/file",
} as const;

/** `acceptForSession` covers everything of the same kind for the rest of the task. */
export const PHONE_DECISIONS = ["accept", "acceptForSession", "decline"] as const;
export type PhoneDecision = (typeof PHONE_DECISIONS)[number];

export interface PhoneApprovalDetail {
  /** The argument of a tool. What a change writes to a file has none. */
  readonly name?: string | undefined;
  readonly text: string;
  /** The file goes on, but the computer kept only this much of it. */
  readonly isCut?: boolean | undefined;
}

export interface PhoneApproval {
  readonly id: string;
  /**
   * `command`, `tool`, `web`, `file-change`, `file-read`, `permission` or `mcp-elicitation`.
   * A tool can also come from an app that the user connected to the agent.
   */
  readonly kind: string;
  /** What exactly the agent asks to do. */
  readonly text: string;
  /** All that goes with it. A change can lack it, when the agent did not say what it writes. */
  readonly details: ReadonlyArray<PhoneApprovalDetail>;
  readonly reason?: string | undefined;
  /** The app that asks, or whose tool it is. */
  readonly app?: string | undefined;
  /** False when some of it is not here. A phone can then only decline. */
  readonly isWhole: boolean;
  /** Empty once the agent that asked is gone. */
  readonly decisions: ReadonlyArray<PhoneDecision>;
}

export interface PhoneSecretField {
  readonly name: string;
  readonly label: string;
  readonly placeholder?: string | undefined;
  /** False for one that anybody may see, such as a user name. */
  readonly isSecret: boolean;
}

export interface PhoneSecretRequest {
  readonly id: string;
  /** This and all other words in it are the agent's own. */
  readonly label: string;
  readonly reason: string;
  /** The page that the user gets it from. */
  readonly url?: string | undefined;
  /** The agent's commands can read it for a day. Otherwise only the program itself uses it. */
  readonly agentCanRead: boolean;
  /** The only one has no name when the agent asked for a single value. */
  readonly fields: ReadonlyArray<PhoneSecretField>;
}

/** All that a task waits on a phone for, and what it has made so far. */
export interface PhoneTask {
  readonly approvals: ReadonlyArray<PhoneApproval>;
  readonly secrets: ReadonlyArray<PhoneSecretRequest>;
  readonly files: TaskFiles;
}
