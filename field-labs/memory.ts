import { DatabaseSync } from "node:sqlite";

export type Scope =
  | { kind: "assignment"; job: string }
  | { kind: "preference"; consent: boolean };
export type Memory = {
  id: number;
  key: string;
  value: string;
  source: string;
  job: string;
  expires: number | null;
  revision: number;
};
type Version = Pick<Memory, "id" | "revision">;
type Write = { key: string; value: string; source: string; expires?: number };
const clockIsValid = (value: number) =>
  Number.isSafeInteger(value) && value >= 0;

export class VisitorMemory {
  private db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS notes(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL, job TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        source TEXT NOT NULL, expires INTEGER, revision INTEGER NOT NULL,
        UNIQUE(owner,job,key)
      );`);
  }
  close() {
    this.db.close();
  }

  remember(owner: string, scope: Scope, note: Write, now: number): void {
    if (
      !owner.trim() ||
      !note.key.trim() ||
      !note.source.trim() ||
      !note.value.trim()
    )
      throw new Error("missing provenance or content");
    if (
      !clockIsValid(now) ||
      (note.expires !== undefined &&
        (!clockIsValid(note.expires) || note.expires <= now))
    ) {
      throw new Error("invalid lifetime");
    }
    if (scope.kind === "preference" && !scope.consent)
      throw new Error("explicit opt-in required");
    if (scope.kind === "assignment" && !scope.job.trim())
      throw new Error("assignment ID required");
    const job = scope.kind === "assignment" ? scope.job : "";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // An expired row may still occupy this key. A new consent creates a
      // new ID so previously issued correction and deletion handles stay stale.
      this.db.prepare(
        "DELETE FROM notes WHERE owner=? AND job=? AND key=? AND expires<=?",
      ).run(owner, job, note.key, now);
      const inserted = this.db.prepare(
        `INSERT INTO notes(owner,job,key,value,source,expires,revision)
         VALUES (?,?,?,?,?,?,1) ON CONFLICT(owner,job,key) DO NOTHING`,
      ).run(owner, job, note.key, note.value, note.source, note.expires ?? null);
      if (!inserted.changes) throw new Error("memory already active; use its current version to correct it");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  inspect(owner: string, job: string, now: number): Memory[] {
    if (!clockIsValid(now)) throw new Error("invalid clock");
    // Return both applicable scopes for inspection. The caller can distinguish a temporary instruction.
    const rows = this.db
      .prepare(
        `SELECT id,key,value,source,job,expires,revision FROM notes
      WHERE owner=? AND job IN ('',?) AND (expires IS NULL OR expires>?)
      ORDER BY key,job`,
      )
      .all(owner, job, now) as Memory[];
    return rows.map((row) => ({ ...row }));
  }

  correct(
    owner: string,
    job: string,
    key: string,
    version: Version,
    value: string,
    source: string,
    now: number,
  ) {
    if (!value.trim() || !source.trim() || !clockIsValid(now))
      throw new Error("valid correction and provenance required");
    const changed = this.db
      .prepare(
        `UPDATE notes SET value=?,source=?,revision=revision+1
      WHERE owner=? AND job=? AND key=? AND id=? AND revision=? AND (expires IS NULL OR expires>?)`,
      )
      .run(
        value,
        source,
        owner,
        job,
        key,
        version.id,
        version.revision,
        now,
      ).changes;
    if (!changed) throw new Error("no current matching memory");
  }

  forget(owner: string, job: string, key: string, version: Version): boolean {
    return (
      this.db
        .prepare(
          "DELETE FROM notes WHERE owner=? AND job=? AND key=? AND id=? AND revision=?",
        )
        .run(owner, job, key, version.id, version.revision).changes === 1
    );
  }
  finish(owner: string, job: string) {
    if (!job.trim()) throw new Error("assignment ID required");
    return Number(
      this.db
        .prepare("DELETE FROM notes WHERE owner=? AND job=?")
        .run(owner, job).changes,
    );
  }
  expire(now: number) {
    if (!clockIsValid(now)) throw new Error("invalid clock");
    return Number(
      this.db
        .prepare("DELETE FROM notes WHERE expires IS NOT NULL AND expires<=?")
        .run(now).changes,
    );
  }
}
