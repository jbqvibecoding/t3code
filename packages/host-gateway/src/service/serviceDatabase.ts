import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { CredentialStore, HostCredentials } from "../hostOAuth.ts";
import type { Task, TaskStore } from "../taskStore.ts";
import { isSettled } from "../taskTracker.ts";

export interface ComputerRecord {
  readonly id: string;
  /** The agent's own id for its user. */
  readonly userId: string;
  /** The Host's MCP URL. */
  readonly host: string;
  /** Whose account it joins, in words its user knows. T3 Code shows it where they approve. */
  readonly accountName: string;
  readonly name: string;
}

export interface TaskRecord {
  readonly computerId: string;
  readonly task: Task;
}

export interface StoredNotice {
  readonly seq: number;
  /** The same for the same news, so telling it again adds nothing. */
  readonly id: string;
  readonly createdAt: number;
  readonly body: object;
}

const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE key_check (sealed BLOB NOT NULL) STRICT;
  CREATE TABLE computers (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    host TEXT NOT NULL,
    account_name TEXT NOT NULL,
    name TEXT NOT NULL,
    credentials BLOB,
    UNIQUE (user_id, host)
  ) STRICT;
  CREATE TABLE tasks (
    user_id TEXT NOT NULL,
    id TEXT NOT NULL,
    computer_id TEXT NOT NULL REFERENCES computers (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    settled_at INTEGER,
    body BLOB NOT NULL,
    PRIMARY KEY (user_id, id)
  ) STRICT;
  CREATE INDEX tasks_of_computer ON tasks (computer_id, created_at);
  CREATE INDEX open_tasks ON tasks (computer_id) WHERE settled_at IS NULL;
  CREATE TABLE notices (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    computer_id TEXT NOT NULL REFERENCES computers (id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    body BLOB
  ) STRICT;
  CREATE INDEX notices_to_deliver ON notices (user_id, seq) WHERE body IS NOT NULL;
`;

const COMPUTER = "SELECT id, user_id AS userId, host, account_name AS accountName, name";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Seals JSON with AES-256-GCM. `place` names its row, so a sealed value is no use in another one. */
class Vault {
  readonly #key: Uint8Array;

  constructor(key: Uint8Array) {
    this.#key = key;
  }

  seal(place: string, value: unknown): Uint8Array {
    const iv = NodeCrypto.randomBytes(IV_BYTES);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(place));
    const sealed = [cipher.update(JSON.stringify(value), "utf8"), cipher.final()];
    return Buffer.concat([iv, cipher.getAuthTag(), ...sealed]);
  }

  open(place: string, sealed: Uint8Array): unknown {
    const iv = sealed.subarray(0, IV_BYTES);
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", this.#key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(Buffer.from(place));
    decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const text = [decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()];
    return JSON.parse(Buffer.concat(text).toString("utf8"));
  }
}

/**
 * What the service must not forget, in one SQLite file. Sign-ins, tasks and notices are sealed; the
 * rest stays readable. One process holds the file: two would both follow every computer.
 */
export class ServiceDatabase {
  readonly #sql: NodeSqlite.DatabaseSync;
  readonly #vault: Vault;

  constructor(path: string, encryptionKey: Uint8Array) {
    if (path !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      // Made here, because SQLite would let the machine's other users read it.
      NodeFS.closeSync(NodeFS.openSync(path, "a", 0o600));
    }
    this.#vault = new Vault(encryptionKey);
    this.#sql = new NodeSqlite.DatabaseSync(path);
    try {
      this.#sql.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL");
      this.#sql.exec("PRAGMA synchronous = FULL");
      this.#prepare();
    } catch (error) {
      this.#sql.close();
      if (error instanceof Error && error.message.includes("database is locked")) {
        throw new Error(`Another process already uses ${path}. Run the service once.`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  #prepare(): void {
    const { user_version: version } = this.#sql.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    if (version === 0) {
      this.#sql.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#sql.prepare("INSERT INTO key_check VALUES (?)").run(this.#vault.seal("key", "ok"));
      this.#sql.exec("COMMIT");
      return;
    }
    if (version !== SCHEMA_VERSION) {
      throw new Error(`The database has version ${version}; this service reads ${SCHEMA_VERSION}.`);
    }
    const check = this.#sql.prepare("SELECT sealed FROM key_check").get();
    try {
      this.#vault.open("key", check?.sealed as Uint8Array);
    } catch (cause) {
      throw new Error("The encryption key is not the one this database was made with.", { cause });
    }
  }

  close(): void {
    this.#sql.close();
  }

  /** Adding a computer the user already has returns that one. */
  addComputer(computer: Omit<ComputerRecord, "id">): ComputerRecord {
    const { userId, host, accountName, name } = computer;
    this.#sql
      .prepare(
        `INSERT INTO computers (id, user_id, host, account_name, name) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, host) DO UPDATE SET account_name = excluded.account_name`,
      )
      .run(NodeCrypto.randomUUID(), userId, host, accountName, name);
    return this.#sql
      .prepare(`${COMPUTER} FROM computers WHERE user_id = ? AND host = ?`)
      .get(userId, host) as unknown as ComputerRecord;
  }

  computers(): ReadonlyArray<ComputerRecord> {
    return this.#sql
      .prepare(`${COMPUTER} FROM computers ORDER BY rowid`)
      .all() as unknown as ReadonlyArray<ComputerRecord>;
  }

  renameComputer(id: string, name: string): void {
    this.#sql.prepare("UPDATE computers SET name = ? WHERE id = ?").run(name, id);
  }

  /** Takes its sign-in, its tasks and their notices along. */
  removeComputer(id: string): void {
    this.#sql.prepare("DELETE FROM computers WHERE id = ?").run(id);
  }

  /** The part of the database that one computer's connection and tracker get to see. */
  storeOf({ id: computerId, userId }: ComputerRecord): CredentialStore & TaskStore {
    const credentialsPlace = `credentials of ${computerId}`;
    return {
      loadCredentials: async () => {
        const row = this.#sql
          .prepare("SELECT credentials FROM computers WHERE id = ?")
          .get(computerId);
        const sealed = row?.credentials;
        return sealed instanceof Uint8Array
          ? (this.#vault.open(credentialsPlace, sealed) as HostCredentials)
          : undefined;
      },
      saveCredentials: async (credentials) => {
        this.#sql
          .prepare("UPDATE computers SET credentials = ? WHERE id = ?")
          .run(this.#vault.seal(credentialsPlace, credentials), computerId);
      },
      loadTask: async (id) => {
        const record = this.task(userId, id);
        return record?.computerId === computerId ? record.task : undefined;
      },
      openTasks: async () => this.#tasks(computerId, "AND settled_at IS NULL"),
      listTasks: async () => this.#tasks(computerId),
      saveTask: async (task) => {
        this.#sql
          .prepare(
            `INSERT INTO tasks (user_id, id, computer_id, created_at, settled_at, body)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (user_id, id) DO UPDATE
             SET body = excluded.body, settled_at = excluded.settled_at
             WHERE computer_id = excluded.computer_id`,
          )
          .run(
            userId,
            task.id,
            computerId,
            Date.now(),
            isSettled(task) ? Date.now() : null,
            this.#vault.seal(`task ${userId} ${task.id}`, task),
          );
      },
    };
  }

  recentTasks(userId: string): ReadonlyArray<TaskRecord> {
    return this.#sql
      .prepare(
        `SELECT user_id, id, computer_id, body FROM tasks
         WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50`,
      )
      .all(userId)
      .map((row) => ({ computerId: String(row.computer_id), task: this.#task(row) }));
  }

  #tasks(computerId: string, which: "" | "AND settled_at IS NULL" = ""): ReadonlyArray<Task> {
    return this.#sql
      .prepare(
        `SELECT user_id, id, body FROM tasks
         WHERE computer_id = ? ${which} ORDER BY created_at DESC, rowid DESC`,
      )
      .all(computerId)
      .map((row) => this.#task(row));
  }

  countUnfinished(computerId: string): number {
    const row = this.#sql
      .prepare("SELECT count(*) AS n FROM tasks WHERE computer_id = ? AND settled_at IS NULL")
      .get(computerId);
    return Number(row?.n);
  }

  task(userId: string, id: string): TaskRecord | undefined {
    const row = this.#sql
      .prepare("SELECT user_id, id, computer_id, body FROM tasks WHERE user_id = ? AND id = ?")
      .get(userId, id);
    return row === undefined
      ? undefined
      : { computerId: String(row.computer_id), task: this.#task(row) };
  }

  /** Returns false when this news was told before. */
  addNotice(notice: {
    readonly id: string;
    readonly userId: string;
    readonly computerId: string;
    readonly type: string;
    readonly body: object;
  }): boolean {
    const { id, userId, computerId, type, body } = notice;
    const { changes } = this.#sql
      .prepare(
        `INSERT OR IGNORE INTO notices (id, user_id, computer_id, type, created_at, body)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, computerId, type, Date.now(), this.#vault.seal(`notice ${id}`, body));
    return changes > 0;
  }

  /** The type of the last of `types` that was told about a computer. */
  lastNoticeType(computerId: string, types: ReadonlyArray<string>): string | undefined {
    const row = this.#sql
      .prepare(
        `SELECT type FROM notices
         WHERE computer_id = ? AND type IN (${types.map(() => "?").join(", ")})
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(computerId, ...types);
    return row === undefined ? undefined : String(row.type);
  }

  usersWithNotices(): ReadonlyArray<string> {
    return this.#sql
      .prepare("SELECT DISTINCT user_id FROM notices WHERE body IS NOT NULL")
      .all()
      .map((row) => String(row.user_id));
  }

  /** The oldest one that the user's agent does not have yet. */
  nextNotice(userId: string): StoredNotice | undefined {
    const row = this.#sql
      .prepare(
        `SELECT seq, id, created_at, body FROM notices
         WHERE user_id = ? AND body IS NOT NULL ORDER BY seq LIMIT 1`,
      )
      .get(userId);
    if (row === undefined) return undefined;
    const id = String(row.id);
    return {
      seq: Number(row.seq),
      id,
      createdAt: Number(row.created_at),
      body: this.#vault.open(`notice ${id}`, row.body as Uint8Array) as object,
    };
  }

  /** Keeps only that it was told. */
  settleNotice(seq: number): void {
    this.#sql.prepare("UPDATE notices SET body = NULL WHERE seq = ?").run(seq);
  }

  /** Forgets tasks that were settled, and what was told, before a point in time. */
  forgetBefore(time: number): void {
    this.#sql.prepare("DELETE FROM tasks WHERE settled_at < ?").run(time);
    this.#sql.prepare("DELETE FROM notices WHERE body IS NULL AND created_at < ?").run(time);
  }

  #task(row: Record<string, NodeSqlite.SQLOutputValue>): Task {
    const place = `task ${String(row.user_id)} ${String(row.id)}`;
    return this.#vault.open(place, row.body as Uint8Array) as Task;
  }
}
