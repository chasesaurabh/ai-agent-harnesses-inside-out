import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Booking = { slot: string | null; revision: number };
type Outcome = "moved" | "slot_unavailable" | "booking_changed";
type Operation = { target: string; expected_revision: number; outcome: Outcome | null };
type Visitor = "ada" | "ben" | "casey";

function atomic<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Each service owns its own database. A non-null slot can have at most one owner.
function createService(path: string, slots: string[], bookings: [string, string | null][]) {
  const db = new DatabaseSync(path);
  try {
    atomic(db, () => {
      db.exec(`
        CREATE TABLE slots (time TEXT PRIMARY KEY);
        CREATE TABLE bookings (
          visitor TEXT PRIMARY KEY,
          slot TEXT UNIQUE REFERENCES slots(time),
          revision INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE operations (
          visitor TEXT NOT NULL REFERENCES bookings(visitor),
          id TEXT NOT NULL,
          target TEXT NOT NULL REFERENCES slots(time),
          expected_revision INTEGER NOT NULL,
          outcome TEXT CHECK(outcome IN ('moved', 'slot_unavailable', 'booking_changed')),
          PRIMARY KEY(visitor, id)
        );
      `);
      const addSlot = db.prepare("INSERT INTO slots VALUES (?)");
      for (const time of slots) addSlot.run(time);
      const addBooking = db.prepare("INSERT INTO bookings(visitor, slot) VALUES (?, ?)");
      for (const [visitor, time] of bookings) addBooking.run(visitor, time);
    });
  } finally {
    db.close();
  }
}

export function openScenario(directory: string) {
  const museum = join(directory, "museum.sqlite");
  const transport = join(directory, "transport.sqlite");
  createService(museum, ["09:00", "10:00", "11:00", "14:00"], [
    ["ada", "09:00"], ["ben", "10:00"], ["casey", "11:00"],
  ]);
  createService(transport, ["14:00"], [["ada", null], ["ben", null], ["another-group", "14:00"]]);
  return { museum, transport };
}

// The trusted caller binds the signed-in visitor when opening the connection.
export class BookingClient {
  private readonly db: DatabaseSync;
  private readonly visitor: string;

  constructor(path: string, visitor: Visitor) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.visitor = visitor;
  }

  close() { this.db.close(); }

  booking(): Booking {
    const row = this.db.prepare("SELECT slot, revision FROM bookings WHERE visitor = ?").get(this.visitor);
    if (!row) throw new Error("No booking record for this session");
    return { slot: row.slot as string | null, revision: Number(row.revision) };
  }

  openings(): string[] {
    const rows = this.db.prepare(`
      SELECT time FROM slots WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE slot = time)
      ORDER BY time
    `).all();
    return rows.map(row => String(row.time));
  }

  receipt(id: string): Operation | undefined {
    const row = this.db.prepare(`
      SELECT target, expected_revision, outcome FROM operations WHERE visitor = ? AND id = ?
    `).get(this.visitor, id);
    return row as Operation | undefined;
  }

  // Trusted confirmation control: binds the displayed destination and booking revision.
  approve(id: string, target: string, displayedRevision: number) {
    atomic(this.db, () => {
      const existing = this.receipt(id);
      if (existing) {
        if (existing.target !== target || existing.expected_revision !== displayedRevision) {
          throw new Error("Approval already bound to different terms");
        }
        return;
      }
      const current = this.booking();
      if (current.revision !== displayedRevision) throw new Error("Refresh the booking before approval");
      if (current.slot === target) throw new Error("This booking is already at the requested time");
      this.db.prepare(`
        INSERT INTO operations(visitor, id, target, expected_revision) VALUES (?, ?, ?, ?)
      `).run(this.visitor, id, target, displayedRevision);
    });
  }

  // Execution gets only a service operation ID. The destination comes from its stored grant.
  commit(id: string): Outcome {
    return atomic(this.db, () => {
      const approved = this.receipt(id);
      if (!approved) throw new Error("No approval for this session and operation");
      if (approved.outcome) return approved.outcome;

      let outcome: Outcome = "booking_changed";
      if (this.booking().revision === approved.expected_revision) {
        const changed = this.db.prepare(`
          UPDATE bookings SET slot = ?, revision = revision + 1
          WHERE visitor = ? AND NOT EXISTS (SELECT 1 FROM bookings WHERE slot = ?)
        `).run(approved.target, this.visitor, approved.target);
        outcome = changed.changes === 1 ? "moved" : "slot_unavailable";
      }
      this.db.prepare("UPDATE operations SET outcome = ? WHERE visitor = ? AND id = ?")
        .run(outcome, this.visitor, id);
      return outcome;
    });
  }
}

export function capacityDemo(directory: string) {
  const paths = openScenario(directory);
  const ada = new BookingClient(paths.museum, "ada");
  const ben = new BookingClient(paths.museum, "ben");
  const casey = new BookingClient(paths.museum, "casey");
  const ride = new BookingClient(paths.transport, "ada");
  try {
    // Pause both clients after their reads and approvals, before either can write.
    const observed = { ada: ada.openings(), ben: ben.openings() };
    ada.approve("visitor-move", "14:00", ada.booking().revision);
    ben.approve("visitor-move", "14:00", ben.booking().revision);
    const race = { ada: ada.commit("visitor-move"), ben: ben.commit("visitor-move") };

    // Separate explicit decisions, each confined to its own service and operation.
    ride.approve("arrange-ride", "14:00", ride.booking().revision);
    const transportOutcome = ride.commit("arrange-ride");
    casey.approve("take-open-place", "09:00", casey.booking().revision);
    casey.commit("take-open-place");
    ada.approve("restore-original", "09:00", ada.booking().revision);
    const restoration = ada.commit("restore-original");
    const replay = ada.commit("visitor-move");
    const adaMuseum = ada.booking();
    const adaTransport = ride.booking();
    const restoreReceipt = ada.receipt("restore-original");
    const groupUpdate = [
      adaMuseum.slot ? `Museum confirmed at ${adaMuseum.slot}.` : "No museum reservation.",
      adaTransport.slot ? `Transport confirmed at ${adaTransport.slot}.` : "No transport reservation.",
      restoreReceipt?.outcome === "slot_unavailable"
        ? `The approved return to ${restoreReceipt.target} was declined. Would you like to consider another option?`
        : `Return request: ${restoreReceipt?.outcome ?? "unconfirmed"}.`,
    ].join(" ");
    return {
      observed, race, transportOutcome, restoration, replay,
      verified: {
        adaMuseum, adaTransport,
        benMuseum: ben.booking(), caseyMuseum: casey.booking(),
        remainingMuseumOptions: ada.openings(),
      },
      groupUpdate,
    };
  } finally {
    for (const client of [ada, ben, casey, ride]) client.close();
  }
}
