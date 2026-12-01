import { DatabaseSync } from "node:sqlite";

// Synthetic parts desk. Version 1 quantities are cartons; version 2 uses pieces.
// Keep pack size at count time separate from the current catalogue size.
type Policy = "copy" | "catalogue" | "recorded";
type Count = {
  id: string; cartons: number; countedPack: number | null;
  currentPack: number; revision: number; recordedReceipt: number | null;
};
type Proposal = { state: "hold" | "ready" | "reconciled"; pieces?: number };

export const counts: Count[] = [
  { id: "C-17", cartons: 2, countedPack: 6, currentPack: 6, revision: 1, recordedReceipt: null },
  { id: "C-18", cartons: 3, countedPack: 6, currentPack: 8, revision: 1, recordedReceipt: null },
  { id: "C-19", cartons: 4, countedPack: null, currentPack: 8, revision: 1, recordedReceipt: null },
  { id: "C-20", cartons: 1, countedPack: 12, currentPack: 12, revision: 1, recordedReceipt: 12 },
  { id: "C-21", cartons: 0, countedPack: 6, currentPack: 8, revision: 1, recordedReceipt: null }
];

export function project(row: Count, policy: Policy): Proposal {
  if (row.recordedReceipt !== null) {
    return { state: "reconciled", pieces: row.recordedReceipt };
  }
  if (policy === "copy") return { state: "ready", pieces: row.cartons };
  if (policy === "recorded" && row.countedPack === null) return { state: "hold" };
  const pack = policy === "catalogue" ? row.currentPack : row.countedPack!;
  return { state: "ready", pieces: row.cartons * pack };
}

// This is a dry-run test oracle from independent fixture evidence:
// signed count sheets for C-17, C-18 and C-21, no dated pack for C-19,
// and a prior posted receipt for C-20.
const expected: Record<string, Proposal> = {
  "C-17": { state: "ready", pieces: 12 },
  "C-18": { state: "ready", pieces: 18 },
  "C-19": { state: "hold" },
  "C-20": { state: "reconciled", pieces: 12 },
  "C-21": { state: "ready", pieces: 0 }
};

export function audit(policy: Policy) {
  return counts.map(row => {
    const actual = project(row, policy);
    const wanted = expected[row.id];
    return { id: row.id, ...actual, accepted: actual.state === wanted.state && actual.pieces === wanted.pieces };
  });
}

export function rehearse() {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE counts(id TEXT PRIMARY KEY, revision INTEGER, pieces INTEGER)");
    db.exec("CREATE TABLE changes(op TEXT PRIMARY KEY, id TEXT, pieces INTEGER)");
    db.prepare("INSERT INTO counts VALUES(?, ?, NULL)").run("C-18", 1);
    const write = (id: string, revision: number, pieces: number, op: string) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const prior = db.prepare("SELECT id,pieces FROM changes WHERE op=?").get(op);
        if (prior) {
          if (prior.id !== id || prior.pieces !== pieces) throw Error("operation_conflict");
          db.exec("COMMIT");
          return "reconciled";
        }
        const updated = db.prepare("UPDATE counts SET pieces=?, revision=revision+1 WHERE id=? AND revision=?")
          .run(pieces, id, revision);
        if (updated.changes !== 1) throw Error("stale_revision");
        db.prepare("INSERT INTO changes VALUES(?,?,?)").run(op, id, pieces);
        db.exec("COMMIT");
        return "committed";
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    db.exec("UPDATE counts SET revision=2 WHERE id='C-18'");
    const attempt = (rev: number, pieces: number) => {
      try { return write("C-18", rev, pieces, "cutover-C-18"); }
      catch (error) { return error instanceof Error ? error.message : String(error); }
    };
    const outcomes = [attempt(1,18), attempt(2,18), attempt(2,18), attempt(2,24)];
    return { outcomes, final: db.prepare("SELECT revision,pieces FROM counts").get(),
      receipts: db.prepare("SELECT COUNT(*) AS n FROM changes").get()!.n };
  } finally { db.close(); }
}
