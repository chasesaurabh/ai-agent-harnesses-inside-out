import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  initial,
  drive,
  MemoryJournal,
  SqliteJournal,
  parseReply,
  inspectLegacyFailure,
  pendingQuestion,
  supplyInput,
} from "../src/harness.ts";
import {
  Museum,
  HOLIDAY,
  UNSPECIFIED,
  lookupNotice,
  visitorApp,
  visitorModel,
  visitorAnswer,
  MOVE_TO,
  bookingApp,
  proposing,
  invoiceApp,
} from "../src/museum.ts";
import {
  opening,
  restart,
  contracts,
  booking,
  editing,
  upgrade,
  takeover,
} from "../src/labs.ts";
import {
  LocalQueue,
  lookupWorkers,
  operate,
  runWorkers,
  rollback,
  migrate,
} from "../src/maintenance.ts";

const museumTest = (name: string, fn: (m: Museum) => Promise<void> | void) =>
  test(name, async () => {
    const m = new Museum();
    try {
      await fn(m);
    } finally {
      m.close();
    }
  });

museumTest(
  "proposal yields zero tool calls, second turn cites last entry",
  async (m) => {
    const out = await opening(m);
    assert.equal(out.callsAfterProposal, 0);
    assert.equal(out.turns, 2);
    assert.equal(out.message, out.direct);
    assert.match(out.message!, /H-24: no at 16:30; last admission 16:00/);
  },
);
museumTest("a missing last admission is explicitly unknown", (m) => {
  assert.equal(
    visitorAnswer({ ...lookupNotice(m, "visitor", UNSPECIFIED) }),
    "H-04: last admission is unspecified.",
  );
});
museumTest(
  "bad calendar dates and malformed tool result fail at the service boundary",
  async (m) => {
    const c = await contracts(m);
    assert.deepEqual(
      [c.malformed, c.extra, c.absent, c.denied, c.invalidResult].map((x) =>
        x.events.at(-1),
      ),
      [
        "invalid_date",
        "wrong_fields",
        "unknown_tool",
        "booking_out_of_scope",
        "invalid_notice_result",
      ],
    );
    assert.equal(c.history, 0);
  },
);
museumTest(
  "another valid holiday is refused before service lookup",
  async (m) => {
    for (const [asked, supplied] of [
      [HOLIDAY, UNSPECIFIED],
      [UNSPECIFIED, HOLIDAY],
    ]) {
      const journal = new MemoryJournal();
      journal.create(initial("wrong-date", asked));
      await drive(
        journal,
        "wrong-date",
        visitorApp(m),
        proposing("lookup_notice", { date: supplied }, "unused"),
      );
      assert.equal(
        journal.events("wrong-date").at(-1)?.code,
        "visit_date_mismatch",
      );
    }
    assert.equal(m.noticeCalls, 0);
  },
);

test("model envelope is explicit", () => {
  for (const incoming of [
    null,
    [],
    { kind: "act", tool: "read", args: [] },
    { kind: "finish", answer: "" },
    { kind: "text" },
  ])
    assert.throws(() => parseReply(incoming), /invalid_model_reply/);
});
museumTest("admission verdict is bound to the requested arrival", async (m) => {
  for (const [id, arrival, expected] of [["before-opening","06:30","no"], ["early","15:30","yes"], ["late","16:30","no"]]) {
    const j = new MemoryJournal();
    j.create(initial(id, "Can I enter at " + arrival + " on " + HOLIDAY + "?"));
    const state = await drive(j, id, visitorApp(m), visitorModel);
    assert.equal(state.phase, "finished");
    assert.match(state.message!, new RegExp(expected + " at " + arrival));
  }
  const j = new MemoryJournal();
  j.create(initial("ambiguous-time", "Can I enter at 4:30 on " + HOLIDAY + "?"));
  const prompt = pendingQuestion(await drive(j, "ambiguous-time", visitorApp(m), visitorModel));
  supplyInput(j, "ambiguous-time", prompt.id, "04:30 pm");
  assert.match((await drive(j, "ambiguous-time", visitorApp(m), visitorModel)).message!, /no at 16:30/);
});

museumTest("a different permitted invoice cannot satisfy the assigned task", async (m) => {
  const j = new MemoryJournal();
  j.create(initial("substitute", "Triage INV-7"));
  await drive(j, "substitute", invoiceApp(m, "reviewer"),
    proposing("read_invoice", { id: "INV-8" }, "within policy"));
  assert.equal(j.events("substitute").at(-1)?.code, "invoice_mismatch");
});

museumTest("receipt visibility is independent of permission for a new write", async (m) => {
  const args = { booking: "school-7", slot: MOVE_TO };
  m.grant("school-staff", ["move", args.booking, args.slot], "receipt-grant");
  const model = proposing("move_booking", args, "Move verified.");
  const app = bookingApp(m, "school-staff", "receipt-grant");
  const j = new MemoryJournal();
  j.create(initial("lost", "move school-7"));
  m.dropNextMoveReply = true;
  assert.equal((await drive(j, "lost", app, model)).phase, "pending");
  m.db.exec("UPDATE approvals SET active=0");
  assert.equal((await drive(j, "lost", app, model)).phase, "finished");
  assert.equal(m.history().length, 1);
  assert.throws(() => app.tools[0].execute(args, "another-op"), /fresh_approval_required/);
});

museumTest("loss of receipt-reading authority leaves a past effect uncertain", async (m) => {
  m.grant("school-staff", ["move", "school-7", MOVE_TO], "inspect-grant");
  const j = new MemoryJournal();
  j.create(initial("hidden", "move school-7"));
  const app = bookingApp(m, "school-staff", "inspect-grant");
  const model = proposing("move_booking", { booking: "school-7", slot: MOVE_TO }, "Move verified.");
  m.dropNextMoveReply = true;
  await drive(j, "hidden", app, model);
  m.db.exec("UPDATE principals SET active=0 WHERE actor='school-staff'");
  assert.equal((await drive(j, "hidden", app, model)).phase, "uncertain");
  assert.equal(m.history().length, 1);
});

museumTest("a missing or replaced write receiver leaves one committed move open for reconciliation", async m => {
  const dir = mkdtempSync(join(tmpdir(), "unavailable-receiver-"));
  const file = join(dir, "runs.sqlite");
  let journal = new SqliteJournal(file);
  const differentMuseum = new Museum();
  try {
    const id = "lost-receipt";
    const args = { booking: "school-7", slot: MOVE_TO };
    m.grant("school-staff", ["move", args.booking, args.slot], "G");
    const app = bookingApp(m, "school-staff", "G");
    const model = proposing("move_booking", args, "Move verified.");
    journal.create(initial(id, "Move my booking"));
    m.dropNextMoveReply = true;
    assert.equal((await drive(journal, id, app, model)).phase, "pending");
    const intent = journal.read(id).state.pending;
    journal.close(); journal = new SqliteJournal(file);
    for (const tools of [[], bookingApp(differentMuseum, "school-staff", "G").tools,
      [{ ...app.tools[0], recoveryKey: "changed-effect-contract" }],
      [{ ...app.tools[0], effect: "read" as const, execute: () => assert.fail("unexpected read") }]]) {
      const paused = await drive(journal, id, { ...app, tools }, () => assert.fail("unexpected model"));
      assert.equal(paused.phase, "pending");
      assert.equal(paused.message, "reconciliation_tool_unavailable");
      assert.deepEqual(paused.pending, intent);
    }
    assert.equal(journal.events(id).filter(e => e.code === "reconciliation_tool_unavailable").length, 1);
    assert.equal((await drive(journal, id, app, model)).phase, "finished");
    assert.equal(m.history().length, 1);
    assert.equal(differentMuseum.history().length, 0);
  } finally {
    journal.close();
    differentMuseum.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

museumTest("an old failed/unknown_tool operation requires an existing receipt from the original receiver", m => {
  const journal = new MemoryJournal();
  const id = "legacy-move", operation = id + ":1";
  const args = { booking: "school-7", slot: MOVE_TO };
  const old = initial(id, "Move the group", 4);
  old.turn = 1;
  old.pending = { tool: "move_booking", args, operation };
  old.phase = "failed";
  journal.create(old);
  journal.commit(id, 0, old, { runId: id, turn: 1, phase: "failed", code: "unknown_tool" });
  const app = bookingApp(m, "school-staff", "G");
  const saved = journal.read(id);
  assert.throws(() => inspectLegacyFailure(journal, id, app), /receipt_history_unverified/);
  assert.deepEqual(journal.read(id), saved);
  assert.equal(m.history().length, 0);
  m.grant("school-staff", ["move", args.booking, args.slot], "G");
  app.tools[0].execute(args, operation);
  assert.throws(() => inspectLegacyFailure(journal, id, bookingApp(m, "school-staff", "G", "deduplicate")), /no_receipt_reader/);
  assert.equal(inspectLegacyFailure(journal, id, app).observations[0].operation, operation);
  assert.equal(journal.read(id).state.phase, "ready");
  assert.equal(m.history().length, 1);
});

museumTest("an unbound legacy move never dispatches a replacement read or a deduplication retry", async m => {
  const journal = new MemoryJournal();
  const id = "old-pending", args = { booking: "school-7", slot: MOVE_TO };
  const old = initial(id, "Move the group");
  old.phase = "pending";
  old.turn = 1;
  old.pending = { tool: "move_booking", args, operation: id + ":1" };
  journal.create(old);
  const app = bookingApp(m, "school-staff", "G", "deduplicate");
  const never = () => assert.fail("unexpected dispatch");
  const wrong = { ...app, tools: [{ ...app.tools[0], effect: "read" as const, execute: never }] };
  assert.equal((await drive(journal, id, wrong, never)).phase, "pending");
  assert.equal((await drive(journal, id, app, never, { verifiedLegacyReceiver: true })).phase, "pending");
  assert.equal(m.history().length, 0);
});

museumTest("wait resumes under same call budget", async (m) => {
  const j = new MemoryJournal();
  j.create(initial("r", "the holiday at 16:30", 3));
  const app = visitorApp(m);
  const prompt = pendingQuestion(await drive(j, "r", app, visitorModel));
  assert.equal(m.noticeCalls, 0);
  supplyInput(j, "r", prompt.id, HOLIDAY);
  assert.equal((await drive(j, "r", app, visitorModel)).phase, "finished");
  assert.equal(j.read("r").state.turn, 3);
  const revision = j.read("r").revision;
  supplyInput(j, "r", prompt.id, HOLIDAY);
  assert.equal(j.read("r").revision, revision);
});
museumTest(
  "deadline aborts a hanging model and prevents tool dispatch",
  async (m) => {
    const j = new MemoryJournal();
    j.create(initial("r", HOLIDAY, 2, 45));
    let aborted = false;
    const result = await drive(
      j,
      "r",
      visitorApp(m),
      (_req, signal) =>
        new Promise((_ok, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            queueMicrotask(() => reject(Error("cancelled provider")));
          });
        }),
    );
    assert.equal(result.phase, "failed");
    assert.equal(j.events("r").at(-1)?.code, "deadline");
    assert.equal(aborted, true);
    assert.equal(m.noticeCalls, 0);
  },
);
museumTest("turn limit stops repeated valid requests", async (m) => {
  const j = new MemoryJournal();
  j.create(initial("r", HOLIDAY, 2));
  await drive(j, "r", visitorApp(m), () => ({
    kind: "act",
    tool: "lookup_notice",
    args: { date: HOLIDAY },
  }));
  assert.equal(m.noticeCalls, 2);
  assert.equal(j.events("r").at(-1)?.code, "turn_limit");
});
test("checkpoint and redacted event are atomic with expected revision", () => {
  const j = new SqliteJournal(":memory:");
  j.create(initial("r", "PRIVATE INTAKE"));
  try {
    const a = j.read("r");
    const e = { runId: "r", turn: 0, phase: "ready" as const, code: "test" };
    j.commit("r", 0, a.state, e);
    assert.throws(() => j.commit("r", 0, a.state, e), /checkpoint changed/);
    assert.equal(j.read("r").revision, 1);
    assert.equal(j.events("r").length, 1);
    assert.doesNotMatch(JSON.stringify(j.events("r")), /PRIVATE INTAKE/);
  } finally {
    j.close();
  }
});
test("a reopened SQLite checkpoint reconstructs the same request", async () =>
  assert.equal((await restart()).sameRequestAfterReopen, true));
for (const contract of ["status", "deduplicate", "neither"] as const) {
  test("after-commit loss under " + contract, async () => {
    const r = await booking(contract);
    assert.equal(r.persistedAfterLoss.phase, "pending");
    assert.equal(r.actualVisit, MOVE_TO);
    assert.equal(r.history.length, 1);
    assert.equal(r.history[0].operation, "move-7:1");
    assert.equal(r.phase, contract === "neither" ? "uncertain" : "finished");
  });
}
museumTest(
  "an expired deduplication-only pending write is never sent",
  async (m) => {
    const j = new MemoryJournal(),
      s = initial("r", "move");
    s.phase = "pending";
    s.deadline = 0;
    s.pending = {
      operation: "r:1",
      tool: "move_booking",
      args: { booking: "school-7", slot: MOVE_TO },
    };
    j.create(s);
    m.grant("school-staff", ["move", "school-7", MOVE_TO], "G");
    const r = await drive(
      j,
      "r",
      bookingApp(m, "school-staff", "G", "deduplicate"),
      () => null,
    );
    assert.equal(r.phase, "pending");
    assert.equal(m.history().length, 0);
  },
);
museumTest(
  "duplicate operation cannot be assigned another booking payload",
  (m) => {
    const a = { booking: "school-7", slot: MOVE_TO },
      b = { ...a, slot: "2030-12-24T15:00" };
    m.grant("school-staff", ["move", a.booking, a.slot], "A");
    m.grant("school-staff", ["move", b.booking, b.slot], "B");
    bookingApp(m, "school-staff", "A").tools[0].execute(a, "one-id");
    assert.throws(
      () => bookingApp(m, "school-staff", "B").tools[0].execute(b, "one-id"),
      /operation_conflict/,
    );
    assert.equal(m.history().length, 1);
    assert.equal(m.visit()?.slot, MOVE_TO);
  },
);
museumTest(
  "stale revision and stale grant produce no draft, fresh grant preserves concurrent edit",
  async (m) => {
    const e = await editing(m);
    assert.equal(e.conflict.events.at(-1), "revision_conflict");
    assert.equal(e.denied.events.at(-1), "fresh_approval_required");
    assert.equal(e.drafts.length, 1);
    assert.match(String(e.drafts[0].body), /Step-free/);
    assert.equal(e.live.revision, 2);
    assert.doesNotMatch(String(e.live.body), /Holiday/);
  },
);
museumTest(
  "worker siblings obey the bound, cancel and hand off to one writer",
  async (m) => {
    const r = await runWorkers(m);
    assert.equal(r.serial.peak, 1);
    assert.equal(r.parallel.peak, 2);
    assert.deepEqual(r.serial.items, r.parallel.items);
    assert.equal(r.cancellation, "cancelled");
    assert.equal(r.draftSaved, true);
    assert.equal(m.drafts().length, 1);
    await assert.rejects(
      lookupWorkers(m, [HOLIDAY], 0, new AbortController().signal),
      /worker_limit/,
    );
  },
);
test("migration and rollback validate untrusted bytes at both version boundaries", () => {
  const v1 = { format: 1, run: "r", visit: "v", time: MOVE_TO, approval: "g" };
  const v2 = migrate(v1);
  for (const bad of [
    null,
    2,
    {},
    { ...v1, format: 3 },
    { ...v1, approval: 0 },
    { ...v1, time: "2030-02-30T10:00" },
    { ...v1, extra: true },
  ]) {
    assert.throws(() => migrate(bad), /migration_invalid/);
  }
  for (const bad of [
    { ...v2, runId: "" },
    { ...v2, operation: null },
    { ...v2, schema: "move/3" },
    { ...v2, extra: true },
    { ...v2, operation: { booking: 1, slot: MOVE_TO } },
    { ...v2, operation: { booking: "v", slot: "2030-12-24T25:30" } },
  ]) {
    assert.throws(() => migrate(bad), /migration_invalid/);
    assert.throws(() => rollback(bad), /cannot_downgrade/);
  }
});

museumTest(
  "worker deadline ends the fanout before late read operations",
  async (m) => {
    await assert.rejects(
      lookupWorkers(
        m,
        [HOLIDAY, UNSPECIFIED],
        2,
        new AbortController().signal,
        30,
        1,
      ),
      (e) => e instanceof Error && e.name === "AbortError",
    );
    assert.equal(m.noticeCalls, 0);
  },
);

museumTest("migration and rollback preserve fields; grants rechecked", (m) => {
  const u = upgrade(m);
  assert.deepEqual(u.converted, u.pinned);
  assert.deepEqual(u.rolledBack, u.pinned);
  assert.equal(u.afterRevocation, "fresh_approval_required");
  assert.equal(u.history, 0);
  assert.throws(
    () =>
      rollback({
        ...u.v2,
        operation: { ...u.v2.operation, extra: "field" },
      } as typeof u.v2),
    /cannot_downgrade/,
  );
});
test("admission controller tracks live capacity, retries, pause and final receipts", () => {
  const r = operate();
  assert.equal(r.limited, true);
  assert.equal(r.beforeBackoff, true);
  assert.equal(r.paused.maxReadyAgeMs, 700);
  assert.deepEqual(r.held, ["move"]);
  assert.equal(r.settled.length, 2);
  const q = new LocalQueue(1);
  q.push({ id: "x", readyAt: 0, attempt: 0, inputTokens: 1, write: false });
  for (const now of [0, 50, 150]) {
    assert.equal(q.take(now)?.id, "x");
    q.release("x", now, "throttled");
  }
  assert.deepEqual(q.settled, [{ id: "x", reason: "throttled" }]);
  assert.equal(q.take(999), undefined);
});
museumTest(
  "invoice transfer fails closed when current threshold changes",
  async (m) => {
    const r = await takeover(m);
    assert.equal(r.baseline.phase, "finished");
    assert.equal(r.inherited.phase, "failed");
    assert.equal(r.repaired.message, "manual review");
    assert.equal(r.denied.events.at(-1), "invoice_out_of_scope");
    m.db
      .prepare("UPDATE invoices SET limitCents=amountCents WHERE id='INV-8'")
      .run();
    const j = new MemoryJournal();
    j.create(initial("threshold", "triage INV-8"));
    const equal = await drive(
      j,
      "threshold",
      invoiceApp(m, "reviewer"),
      proposing("read_invoice", { id: "INV-8" }, "within policy"),
    );
    assert.equal(equal.phase, "finished");
  },
);
test("three distinct Node processes recover from deliberate exit immediately after SQLite commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "booking-process-"));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  function child(stage: string) {
    return spawnSync(process.execPath, [cli, "booking-stage", stage, dir], {
      encoding: "utf8",
    });
  }
  try {
    assert.equal(child("prepare").status, 0);
    assert.equal(child("crash").status, 75);
    const inspected = JSON.parse(child("inspect").stdout);
    assert.equal(inspected.checkpoint.phase, "pending");
    assert.equal(inspected.history.length, 1);
    const recovered = JSON.parse(child("recover").stdout);
    assert.equal(recovered.checkpoint.phase, "finished");
    assert.equal(recovered.history.length, 1);
    assert.equal(child("prepare").status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
