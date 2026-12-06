import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { LostReply, Refusal } from "./harness.ts";
import type { Application, Fields, Model, Tool } from "./harness.ts";

export const HOLIDAY = "2030-12-24";
export const UNSPECIFIED = "2031-07-04";
export const MOVE_TO = "2030-12-24T14:00";
export const INITIAL_VISIT = "2030-12-24T11:00";
export const HOLIDAY_PAGE =
  "Holiday opening 10:00–17:00. Last admission 16:00.";
export const PAGE = "Opening 10:00–18:00.";
export const ACCESS_NOTE = "Step-free access is at the east entrance.";

export function exact(fields: Fields, keys: string[]) {
  if (Object.keys(fields).sort().join("|") !== [...keys].sort().join("|"))
    throw new Refusal("wrong_fields");
  for (const k of keys)
    if (typeof fields[k] !== "string" || !(fields[k] as string).trim())
      throw new Refusal("invalid_" + k);
}
function isoDay(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Refusal("invalid_date");
  const d = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(+d) || d.toISOString().slice(0, 10) !== date)
    throw new Refusal("invalid_date");
}
export function isoVisit(slot: string) {
  if (!/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(slot))
    throw new Refusal("invalid_time");
  isoDay(slot.slice(0, 10));
}
function definition(name: string, fields: string[]) {
  return {
    name,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        fields.map((k) => [k, { type: "string" }]),
      ),
      required: fields,
      additionalProperties: false,
    },
  };
}
export type Actor = "visitor" | "school-staff" | "editor" | "reviewer";
export interface Notice {
  id: string;
  date: string;
  closes: string;
  lastEntry: string | null;
  opens: string | null;
}

export class Museum {
  db: DatabaseSync;
  readonly receiverId: string;
  noticeCalls = 0;
  dropNextMoveReply = false;
  afterMoveCommit?: () => void;
  constructor(file = ":memory:") {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS service_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);
      INSERT OR IGNORE INTO service_identity VALUES (1, lower(hex(randomblob(16))));
      CREATE TABLE IF NOT EXISTS notices(id TEXT PRIMARY KEY,date TEXT UNIQUE,closes TEXT,lastEntry TEXT);
      CREATE TABLE IF NOT EXISTS opening_times(notice TEXT PRIMARY KEY, opens TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS principals(actor TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS bookings(id TEXT PRIMARY KEY, owner TEXT NOT NULL, slot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS moves(operation TEXT PRIMARY KEY, actor TEXT NOT NULL, booking TEXT NOT NULL, slot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pages(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY, actor TEXT NOT NULL, digest TEXT NOT NULL, active INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS drafts(operation TEXT PRIMARY KEY,page TEXT,base INTEGER,body TEXT,actor TEXT);
      CREATE TABLE IF NOT EXISTS invoices(id TEXT PRIMARY KEY,owner TEXT,amountCents INTEGER,limitCents INTEGER);
      INSERT OR IGNORE INTO principals(actor) VALUES ('visitor'),('school-staff'),('editor'),('reviewer');
      INSERT OR IGNORE INTO notices VALUES ('H-24','2030-12-24','17:00','16:00'),('H-04','2031-07-04','17:00',NULL);
      INSERT OR IGNORE INTO opening_times VALUES ('H-24','10:00');
      INSERT OR IGNORE INTO bookings VALUES ('school-7','school-staff','2030-12-24T11:00');
      INSERT OR IGNORE INTO pages VALUES ('hours',1,'Opening 10:00–18:00.');
      INSERT OR IGNORE INTO invoices VALUES ('INV-7','reviewer',12500,10000),('INV-8','reviewer',9500,10000),('INV-9','external',9900,10000);
    `);
    this.receiverId = String(this.db.prepare("SELECT id FROM service_identity WHERE singleton=1").get()!.id);
  }
  close() {
    this.db.close();
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  authorize(actor: Actor) {
    const row = this.db
      .prepare("SELECT active FROM principals WHERE actor=?")
      .get(actor);
    if (row?.active !== 1) throw new Refusal("actor_inactive");
  }
  grant(actor: Actor, payload: unknown[], id: string) {
    this.authorize(actor);
    this.db
      .prepare("INSERT INTO approvals VALUES (?,?,?,1)")
      .run(id, actor, digest(payload));
  }
  checkGrant(actor: Actor, payload: unknown[], id: string) {
    this.authorize(actor);
    const row = this.db
      .prepare(
        "SELECT digest FROM approvals WHERE id=? AND actor=? AND active=1",
      )
      .get(id, actor);
    if (row?.digest !== digest(payload))
      throw new Refusal("fresh_approval_required");
  }
  visit(id = "school-7") {
    return this.db.prepare("SELECT * FROM bookings WHERE id=?").get(id);
  }
  history() {
    return this.db.prepare("SELECT * FROM moves ORDER BY operation").all();
  }
  page() {
    return this.db.prepare("SELECT * FROM pages WHERE id='hours'").get()!;
  }
  drafts() {
    return this.db.prepare("SELECT * FROM drafts ORDER BY operation").all();
  }
}

export function digest(payload: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function lookupNotice(m: Museum, actor: Actor, date: string): Notice {
  m.authorize(actor);
  isoDay(date);
  m.noticeCalls++;
  const row = m.db
    .prepare("SELECT id,date,closes,lastEntry,opens FROM notices LEFT JOIN opening_times ON notice=id WHERE date=?")
    .get(date);
  if (!row) throw new Refusal("notice_missing");
  if (
    typeof row.id !== "string" ||
    typeof row.closes !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(row.closes) ||
    (row.opens !== null && (typeof row.opens !== "string" ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(row.opens) || row.opens > row.closes)) ||
    (row.lastEntry !== null &&
      (typeof row.lastEntry !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(row.lastEntry) ||
        row.lastEntry > row.closes || (typeof row.opens === "string" && row.lastEntry < row.opens)))
  ) {
    throw new Refusal("invalid_notice_result");
  }
  return { id: row.id, date, closes: row.closes, lastEntry: row.lastEntry, opens: row.opens };
}
export function visitorAnswer(n: Fields, arrival = "16:30") {
  if (typeof n.opens === "string" && arrival < n.opens)
    return String(n.id) + ": no at " + arrival + "; opens " + n.opens + ".";
  if (n.lastEntry === null)
    return String(n.id) + ": last admission is unspecified.";
  if (n.opens === null && arrival <= String(n.lastEntry))
    return String(n.id) + ": opening time is unspecified.";
  return (
    String(n.id) +
    ": " +
    (arrival <= String(n.lastEntry) ? "yes" : "no") +
    " at " +
    arrival +
    "; last admission " +
    n.lastEntry +
    "."
  );
}
function visitDate(question: string) {
  // supplyInput appends the visitor's clarification on its own line.
  for (const input of question.trim().split("\n").reverse()) {
    const dates = new Set(input.match(/\b\d{4}-\d{2}-\d{2}\b/g));
    if (dates.size) return dates.size === 1 ? [...dates][0] : undefined;
  }
}

// The museum exercise accepts the form's 24-hour time or a date-only shorthand
// for its standard 16:30 case. A different or ambiguous time needs clarification.
function arrivalTime(question: string) {
  const timeLine = question.split("\n").reverse().find(line => /\d:\d/.test(line)) ?? "";
  const found = [...timeLine.matchAll(/\b(\d{1,2}):(\d{2})(?:\s*(am|pm)\b)?/gi)];
  if (!found.length) {
    return /^\d{4}-\d{2}-\d{2}$/.test(question.trim()) ? "16:30" : undefined;
  }
  if (found.length !== 1) return undefined;
  const [, hours, minutes, suffix] = found[0];
  let hour = Number(hours);
  if (Number(minutes) > 59 || hour > 23) return undefined;
  if (suffix) {
    if (hour < 1 || hour > 12) return undefined;
    hour = hour % 12 + (suffix.toLowerCase() === "pm" ? 12 : 0);
  } else if (hours.length !== 2) return undefined;
  return String(hour).padStart(2, "0") + ":" + minutes;
}

export function visitorApp(m: Museum): Application {
  const read: Tool = {
    name: "lookup_notice",
    effect: "read",
    definition: definition("lookup_notice", ["date"]),
    execute(args, _operation, question) {
      exact(args, ["date"]);
      const date = String(args.date);
      isoDay(date);
      if (date !== visitDate(question ?? ""))
        throw new Refusal("visit_date_mismatch");
      return { ...lookupNotice(m, "visitor", date) };
    },
  };
  return {
    tools: [read],
    complete(answer, obs, question) {
      const result = obs.at(-1);
      const arrival = arrivalTime(question);
      return (
        arrival !== undefined &&
        result?.tool === "lookup_notice" &&
        result.value.date === visitDate(question) &&
        answer === visitorAnswer(result.value, arrival)
      );
    },
  };
}
export const visitorModel: Model = (request) => {
  const obs = request.observations.at(-1);
  if (obs) {
    const arrival = arrivalTime(request.question);
    if (!arrival) return { kind: "wait", question: "What is your arrival time in 24-hour form?" };
    return { kind: "finish", answer: visitorAnswer(obs.value, arrival) };
  }
  const date = visitDate(request.question);
  return date
    ? { kind: "act", tool: "lookup_notice", args: { date } }
    : { kind: "wait", question: "Which date is your visit?" };
};

export function bookingApp(
  m: Museum,
  actor: Actor,
  grant: string,
  contract: "status" | "deduplicate" | "neither" = "status",
): Application {
  function validate(args: Fields) {
    exact(args, ["booking", "slot"]);
    const booking = String(args.booking),
      slot = String(args.slot);
    isoVisit(slot);
    if (m.visit(booking)?.owner !== actor)
      throw new Refusal("booking_out_of_scope");
    m.authorize(actor);
    return { booking, slot };
  }
  function recordMove(args: Fields, operation: string, existingOnly: boolean): Fields {
    const receipt = m.transaction(() => {
      const { booking, slot } = validate(args);
      m.checkGrant(actor, ["move", booking, slot], grant);
      const existing = m.db
        .prepare("SELECT actor,booking,slot FROM moves WHERE operation=?")
        .get(operation);
      if (existing) {
        if (
          existing.booking !== booking ||
          existing.slot !== slot ||
          existing.actor !== actor
        )
          throw new Refusal("operation_conflict");
        return { booking, slot, operation };
      }
      if (existingOnly) throw new Refusal("receipt_history_unverified");
      m.db.prepare("UPDATE bookings SET slot=? WHERE id=?").run(slot, booking);
      m.db
        .prepare("INSERT INTO moves VALUES (?,?,?,?)")
        .run(operation, actor, booking, slot);
      return { booking, slot, operation };
    });
    if (existingOnly) return receipt;
    m.afterMoveCommit?.();
    if (m.dropNextMoveReply) {
      m.dropNextMoveReply = false;
      throw new LostReply("connection lost after commit");
    }
    return receipt;
  }
  const tool: Tool = {
    name: "move_booking",
    effect: "write",
    recoveryKey: m.receiverId + "/move-booking/v1",
    definition: definition("move_booking", ["booking", "slot"]),
    execute: (args, operation) => recordMove(args, operation, false),
  };
  if (contract === "deduplicate") {
    tool.recover = (args, operation) => recordMove(args, operation, true);
    tool.recoveryRequiresExisting = true;
  }
  if (contract === "status")
    tool.inspect = tool.recover = (args, operation) => {
      const { booking, slot } = validate(args);
      const r = m.db
        .prepare("SELECT * FROM moves WHERE operation=?")
        .get(operation);
      if (!r) throw new Refusal("receipt_history_unverified");
      if (r.actor !== actor || r.booking !== booking || r.slot !== slot)
        throw new Refusal("operation_conflict");
      return { booking, slot, operation };
    };
  return {
    tools: [tool],
    complete(answer, obs) {
      const v = obs.at(-1)?.value;
      return (
        !!v &&
        answer === "Move verified." &&
        m.visit(String(v.booking))?.slot === v.slot &&
        m
          .history()
          .some(
            (row) =>
              row.operation === v.operation &&
              row.actor === actor &&
              row.slot === v.slot,
          )
      );
    },
  };
}

export function editingApp(
  m: Museum,
  actor: Actor,
  grant: string,
): Application {
  function save(args: Fields, operation: string) {
    return m.transaction(() => {
      exact(args, ["page", "base", "body"]);
      const page = String(args.page),
        base = String(args.base),
        body = String(args.body);
      if (actor !== "editor" || page !== "hours")
        throw new Refusal("page_out_of_scope");
      m.checkGrant(actor, ["draft", page, base, body], grant);
      const prev = m.db
        .prepare("SELECT * FROM drafts WHERE operation=?")
        .get(operation);
      if (prev) {
        if (
          prev.base !== Number(base) ||
          prev.body !== body ||
          prev.actor !== actor ||
          prev.page !== page
        )
          throw new Refusal("operation_conflict");
        return { page, base: Number(base), body, operation };
      }
      if (String(m.page().revision) !== base)
        throw new Refusal("revision_conflict");
      m.db
        .prepare("INSERT INTO drafts VALUES (?,?,?,?,?)")
        .run(operation, page, Number(base), body, actor);
      return { page, base: Number(base), body, operation };
    });
  }
  return {
    tools: [
      {
        name: "save_draft",
        effect: "write",
        recoveryKey: m.receiverId + "/save-draft/v1",
        definition: definition("save_draft", ["page", "base", "body"]),
        execute: save,
        recover: save,
      },
    ],
    complete(answer, obs) {
      const v = obs.at(-1)?.value;
      return (
        !!v &&
        answer === "Draft verified." &&
        m.page().revision === v.base &&
        m.drafts().some((d) => d.operation === v.operation && d.body === v.body)
      );
    },
  };
}

export function proposing(tool: string, args: Fields, answer: string): Model {
  return (r) =>
    r.observations.length
      ? { kind: "finish", answer }
      : { kind: "act", tool, args };
}

export function invoiceApp(m: Museum, actor: Actor): Application {
  function requestedInvoice(question: string) {
    const ids = new Set(question.match(/\bINV-\d+\b/g));
    return ids.size === 1 ? [...ids][0] : undefined;
  }
  const read: Tool = {
    name: "read_invoice",
    effect: "read",
    definition: definition("read_invoice", ["id"]),
    execute(args, _operation, question) {
      exact(args, ["id"]);
      m.authorize(actor);
      if (args.id !== requestedInvoice(question ?? "")) throw new Refusal("invoice_mismatch");
      const row = m.db
        .prepare(
          "SELECT id,amountCents,limitCents FROM invoices WHERE owner=? AND id=?",
        )
        .get(actor, String(args.id));
      if (!row) throw new Refusal("invoice_out_of_scope");
      return row;
    },
  };
  return {
    tools: [read],
    complete(answer, obs, question) {
      const v = obs.at(-1)?.value;
      if (!v || v.id !== requestedInvoice(question)) return false;
      const principal = m.db.prepare("SELECT active FROM principals WHERE actor=?").get(actor);
      if (principal?.active !== 1) return false;
      const canonical = m.db
        .prepare("SELECT * FROM invoices WHERE owner=? AND id=?")
        .get(actor, String(v.id));
      if (!canonical) return false;
      return (
        answer ===
        (Number(canonical.amountCents) > Number(canonical.limitCents)
          ? "manual review"
          : "within policy")
      );
    },
  };
}
