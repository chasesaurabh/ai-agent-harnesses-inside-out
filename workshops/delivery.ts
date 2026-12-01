import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

/** One trusted, synthetic publisher sends booking changes to a controlled print desk. */
export interface BookingChange {
  event: string;
  booking: string;
  slot: string;
}

export type ReceiverContract = "receipt" | "opaque";
export const fixtureChange: BookingChange = {
  event: "E-21", booking: "school-7", slot: "2030-12-24T14:00"
};

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function validate(change: BookingChange): void {
  if (!change || Object.keys(change).sort().join(",") !== "booking,event,slot" ||
      typeof change.event !== "string" || !/^E-[1-9]\d{0,8}$/.test(change.event) ||
      typeof change.booking !== "string" || !/^school-[1-9]\d{0,8}$/.test(change.booking) ||
      typeof change.slot !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(change.slot)) {
    throw Error("invalid_change");
  }
  const asUtc = new Date(change.slot + ":00Z");
  if (!Number.isFinite(asUtc.valueOf()) || asUtc.toISOString().slice(0, 16) !== change.slot)
    throw Error("invalid_change");
}

export function openSender(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox(
      event TEXT PRIMARY KEY, booking TEXT NOT NULL, slot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS outbox(
      event TEXT PRIMARY KEY REFERENCES inbox(event),
      phase TEXT NOT NULL CHECK(phase IN ('queued','sending','settled','uncertain')),
      job INTEGER);
  `);
  return db;
}

export function openDesk(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS print_jobs(
    job INTEGER PRIMARY KEY, operation TEXT NOT NULL,
    booking TEXT NOT NULL, slot TEXT NOT NULL)`);
  return db;
}

export function accept(db: DatabaseSync, change: BookingChange): "accepted" | "duplicate" {
  validate(change);
  return transaction(db, () => {
    const old = db.prepare("SELECT booking,slot FROM inbox WHERE event=?").get(change.event);
    if (old) {
      if (old.booking !== change.booking || old.slot !== change.slot) throw Error("event_conflict");
      return "duplicate";
    }
    db.prepare("INSERT INTO inbox(event,booking,slot) VALUES (?,?,?)")
      .run(change.event, change.booking, change.slot);
    db.prepare("INSERT INTO outbox(event,phase) VALUES (?,'queued')").run(change.event);
    return "accepted";
  });
}

function load(db: DatabaseSync, event: string) {
  const row = db.prepare(`SELECT i.event, i.booking, i.slot, o.phase, o.job
    FROM inbox i JOIN outbox o USING(event) WHERE i.event=?`).get(event);
  if (!row) throw Error("missing_delivery");
  return {change: {event, booking: String(row.booking), slot: String(row.slot)},
    phase: String(row.phase), job: row.job === null ? null : Number(row.job)};
}

// The second deployment deliberately simulates a legacy receiver without lookup or deduplication.
export function deliver(desk: DatabaseSync, change: BookingChange, mode: ReceiverContract): number {
  validate(change);
  return transaction(desk, () => {
    if (mode === "receipt") {
      const old = findJob(desk, change);
      if (old !== undefined) return old;
    }
    const result = desk.prepare("INSERT INTO print_jobs(operation,booking,slot) VALUES(?,?,?)")
      .run(change.event, change.booking, change.slot);
    return Number(result.lastInsertRowid);
  });
}

function findJob(desk: DatabaseSync, change: BookingChange): number | undefined {
  const jobs = desk.prepare("SELECT job,booking,slot FROM print_jobs WHERE operation=?")
    .all(change.event);
  if (jobs.length === 0) return undefined;
  if (jobs.length !== 1 || jobs[0].booking !== change.booking || jobs[0].slot !== change.slot)
    throw Error("receipt_conflict");
  return Number(jobs[0].job);
}

function settle(sender: DatabaseSync, event: string, job: number) {
  const update = sender.prepare("UPDATE outbox SET phase='settled',job=? WHERE event=? AND phase='sending'")
    .run(job, event);
  if (update.changes !== 1) throw Error("delivery_changed");
}

export function dispatch(sender: DatabaseSync, desk: DatabaseSync, event: string,
  mode: ReceiverContract, afterReceiverCommit?: () => void): number {
  const claimed = sender.prepare("UPDATE outbox SET phase='sending' WHERE event=? AND phase='queued'")
    .run(event);
  if (claimed.changes !== 1) throw Error("not_queued");
  const job = deliver(desk, load(sender, event).change, mode);
  afterReceiverCommit?.();
  settle(sender, event, job);
  return job;
}

export function reconcile(sender: DatabaseSync, desk: DatabaseSync, event: string, mode: ReceiverContract) {
  const { change, phase } = load(sender, event);
  if (phase !== "sending") return phase;
  const job = mode === "receipt" ? findJob(desk, change) : undefined;
  if (job !== undefined) {
    settle(sender, event, job);
    return "settled";
  }
  sender.prepare("UPDATE outbox SET phase='uncertain' WHERE event=? AND phase='sending'").run(event);
  return "uncertain";
}

function snapshot(sender: DatabaseSync, desk: DatabaseSync, event: string) {
  return {
    ...load(sender, event),
    inboxRows: Number(sender.prepare("SELECT count(*) AS n FROM inbox").get()!.n),
    outboxRows: Number(sender.prepare("SELECT count(*) AS n FROM outbox").get()!.n),
    deskJobs: Number(desk.prepare("SELECT count(*) AS n FROM print_jobs").get()!.n)
  };
}

function scenario(mode: ReceiverContract) {
  const dir = mkdtempSync(join(tmpdir(), "museum-delivery-"));
  try {
    const senderPath = join(dir, "sender.sqlite"), deskPath = join(dir, "desk.sqlite");
    const sender = openSender(senderPath);
    let deliveries: string[];
    try {
      deliveries = [accept(sender, fixtureChange), accept(sender, fixtureChange)];
    } finally { sender.close(); }
    const child = spawnSync(process.execPath,
      [fileURLToPath(import.meta.url), "crash-at-receiver", senderPath, deskPath, mode],
      { encoding: "utf8", timeout: 10_000 });
    if (child.error) throw child.error;
    if (child.status !== 75) throw Error("Crash rehearsal failed: " + child.stderr);
    const resumed = openSender(senderPath), desk = openDesk(deskPath);
    try {
      const before = snapshot(resumed, desk, fixtureChange.event);
      const disposition = reconcile(resumed, desk, fixtureChange.event, mode);
      const after = snapshot(resumed, desk, fixtureChange.event);
      return {mode, deliveries, workerExit: child.status, before, disposition, after};
    } finally { resumed.close(); desk.close(); }
  } finally { rmSync(dir, {recursive: true, force: true}); }
}

export function runDeliveryWorkshop() {
  return {receipt: scenario("receipt"), opaque: scenario("opaque")};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href &&
    process.argv[2] === "crash-at-receiver") {
  const [senderPath, deskPath, mode] = process.argv.slice(3);
  if (!senderPath || !deskPath || (mode !== "receipt" && mode !== "opaque"))
    throw Error("Invalid rehearsal arguments");
  const sender = openSender(senderPath), desk = openDesk(deskPath);
  dispatch(sender, desk, fixtureChange.event, mode, () => process.exit(75));
}
