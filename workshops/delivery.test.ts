import assert from "node:assert/strict";
import test from "node:test";
import { accept, deliver, dispatch, fixtureChange, openDesk, openSender, reconcile, runDeliveryWorkshop } from "./delivery.ts";

test("inbox distinguishes retries from conflicting bodies and invalid dates", () => {
  const sender = openSender(":memory:");
  try {
    assert.equal(accept(sender, fixtureChange), "accepted");
    assert.equal(accept(sender, {...fixtureChange}), "duplicate");
    assert.throws(() => accept(sender, {...fixtureChange, slot:"2030-12-24T15:00"}), /event_conflict/);
    assert.throws(() => accept(sender, {...fixtureChange, slot:"2030-02-30T13:00"}), /invalid_change/);
    assert.equal(sender.prepare("SELECT slot FROM inbox").get()?.slot, fixtureChange.slot);
    assert.equal(sender.prepare("SELECT count(*) AS n FROM outbox").get()?.n, 1);
  } finally { sender.close(); }
});

test("inbox insert rolls back when the outbox insert fails", () => {
  const sender = openSender(":memory:");
  try {
    sender.exec("CREATE TRIGGER stop_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
    assert.throws(() => accept(sender, fixtureChange), /fixture failure/);
    for (const table of ["inbox","outbox"])
      assert.equal(sender.prepare("SELECT count(*) AS n FROM " + table).get()?.n, 0);
    sender.exec("DROP TRIGGER stop_outbox");
    assert.equal(accept(sender, fixtureChange), "accepted");
  } finally { sender.close(); }
});

test("receipt-capable desk reuses a matching job and rejects a changed body; opaque accepts both", () => {
  for (const mode of ["receipt","opaque"] as const) {
    const desk = openDesk(":memory:");
    try {
      assert.equal(deliver(desk, fixtureChange, mode), 1);
      assert.equal(deliver(desk, fixtureChange, mode), mode === "receipt" ? 1 : 2);
      if (mode === "receipt")
        assert.throws(() => deliver(desk, {...fixtureChange, slot:"2030-12-24T15:00"}, mode), /receipt_conflict/);
    } finally { desk.close(); }
  }
});

test("actual worker exits after commit; only one deployment permits automatic settlement", () => {
  const result = runDeliveryWorkshop();
  for (const mode of ["receipt","opaque"] as const) {
    const run = result[mode];
    assert.deepEqual(run.deliveries, ["accepted","duplicate"]);
    assert.equal(run.workerExit, 75);
    assert.deepEqual(run.before, {change:fixtureChange, phase:"sending", job:null, inboxRows:1, outboxRows:1, deskJobs:1});
    assert.deepEqual(run.after, {...run.before, phase:mode === "receipt" ? "settled" : "uncertain", job:mode === "receipt" ? 1 : null});
    assert.equal(run.disposition, run.after.phase);
  }
});

test("unobserved effect is held; repeated reconciliation and duplicate intake do not requeue", () => {
  const sender = openSender(":memory:"), desk = openDesk(":memory:");
  try {
    accept(sender, fixtureChange);
    sender.prepare("UPDATE outbox SET phase='sending' WHERE event=?").run(fixtureChange.event);
    assert.equal(reconcile(sender, desk, fixtureChange.event, "receipt"), "uncertain");
    assert.equal(accept(sender, fixtureChange), "duplicate");
    assert.equal(reconcile(sender, desk, fixtureChange.event, "receipt"), "uncertain");
    assert.throws(() => dispatch(sender, desk, fixtureChange.event, "receipt"), /not_queued/);
    assert.equal(desk.prepare("SELECT count(*) AS n FROM print_jobs").get()?.n, 0);
  } finally { sender.close(); desk.close(); }
});

test("completed ordinary delivery stays settled when the input is repeated", () => {
  const sender = openSender(":memory:"), desk = openDesk(":memory:");
  try {
    accept(sender, fixtureChange);
    assert.equal(dispatch(sender, desk, fixtureChange.event, "receipt"), 1);
    assert.equal(accept(sender, fixtureChange), "duplicate");
    assert.equal(reconcile(sender, desk, fixtureChange.event, "receipt"), "settled");
    assert.throws(() => dispatch(sender, desk, fixtureChange.event, "receipt"), /not_queued/);
    assert.equal(desk.prepare("SELECT count(*) AS n FROM print_jobs").get()?.n, 1);
  } finally { sender.close(); desk.close(); }
});
