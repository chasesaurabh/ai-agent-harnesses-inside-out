import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { drive, initial, MemoryJournal, SqliteJournal } from "../src/harness.ts";
import { bookingApp, MOVE_TO, Museum, proposing } from "../src/museum.ts";

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "museum-receipt-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
function stage(name: string, dir: string) {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const child = spawnSync(process.execPath, [cli, "booking-stage", name, dir], { encoding: "utf8" });
  assert.equal(child.status, name === "crash" ? 75 : 0, child.stderr);
  return name === "crash" ? undefined : JSON.parse(child.stdout);
}
function receiver(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT id FROM service_identity WHERE singleton=1").get()!.id; }
  finally { db.close(); }
}

test("same receiver ID after a bare restore cannot prove the booking never moved", t => {
  const dir = temporary(t), original = join(dir, "original"), restored = join(dir, "restored");
  const service = join(original, "museum.sqlite"), backup = join(dir, "before.sqlite");
  stage("prepare", original);
  copyFileSync(service, backup); // Copy only closed service files in this exercise.
  stage("crash", original);
  mkdirSync(restored);
  copyFileSync(join(original, "runs.sqlite"), join(restored, "runs.sqlite"));
  copyFileSync(backup, join(restored, "museum.sqlite"));
  assert.equal(receiver(service), receiver(backup));
  const good = stage("recover", original);
  assert.equal(good.checkpoint.phase, "finished");
  assert.equal(good.history.length, 1);
  const gap = stage("recover", restored);
  assert.equal(gap.checkpoint.phase, "uncertain");
  assert.equal(gap.events.at(-1).code, "receipt_history_unverified");
  assert.equal(gap.checkpoint.pending.operation, good.history[0].operation);
  assert.equal(gap.history.length, 0);
  assert.deepEqual(stage("recover", restored), gap);
  copyFileSync(service, join(restored, "museum.sqlite"));
  const settled = stage("recover", restored);
  assert.equal(settled.checkpoint.phase, "finished");
  assert.deepEqual(settled.history, good.history);
});

test("a durable before-dispatch hold can settle the operation without a receipt lookup", t => {
  const dir = temporary(t);
  stage("prepare", dir);
  const held = stage("hold", dir);
  assert.equal(held.checkpoint.pending.dispatchWithheld, true);
  assert.equal(held.history.length, 0);
  const closed = stage("recover", dir);
  assert.equal(closed.checkpoint.phase, "failed");
  assert.equal(closed.events.at(-1).code, "operation_not_dispatched");
  assert.equal(closed.history.length, 0);
});

test("a previously terminal missing-receipt verdict can be reconsidered by inspection only", t => {
  const root = temporary(t), incident = join(root, "incident"), backup = join(root, "backup");
  const original = join(root, "intact"), service = join(incident, "museum.sqlite");
  stage("prepare", incident);
  copyFileSync(service, backup);
  stage("crash", incident);
  copyFileSync(service, original);
  copyFileSync(backup, service);
  const journal = new SqliteJournal(join(incident, "runs.sqlite"));
  try {
    const { state, revision } = journal.read("move-7");
    state.phase = "failed";
    journal.commit(state.runId, revision, state, {
      runId: state.runId, turn: state.turn, phase: "failed", code: "operation_not_committed",
      operation: state.pending!.operation, tool: "move_booking",
    });
  } finally { journal.close(); }
  const gap = stage("recover-legacy", incident);
  assert.equal(gap.checkpoint.phase, "uncertain");
  assert.equal(gap.history.length, 0);
  copyFileSync(original, service);
  const settled = stage("recover", incident);
  assert.equal(settled.checkpoint.phase, "finished");
  assert.equal(settled.history.length, 1);
});

test("deduplicating recovery returns a retained receipt and never recreates a missing move", async t => {
  const dir = temporary(t), service = join(dir, "museum.sqlite");
  const backup = join(dir, "before.sqlite"), intact = join(dir, "intact.sqlite");
  const id = "group", grant = "G", args = { booking: "school-7", slot: MOVE_TO };
  const journal = new SqliteJournal(join(dir, "runs.sqlite"));
  try {
    journal.create(initial(id, "Move our visit", 4, 60_000));
    let museum = new Museum(service);
    museum.grant("school-staff", ["move", args.booking, args.slot], grant);
    museum.close();
    copyFileSync(service, backup);
    const attempt = () => drive(journal, id, bookingApp(museum, "school-staff", grant, "deduplicate"),
      proposing("move_booking", args, "Move verified."));
    museum = new Museum(service);
    try {
      museum.dropNextMoveReply = true;
      assert.equal((await attempt()).phase, "pending");
      assert.equal(museum.history().length, 1);
    } finally { museum.close(); }
    copyFileSync(service, intact);
    copyFileSync(backup, service);
    museum = new Museum(service);
    try {
      assert.equal((await attempt()).phase, "uncertain");
      assert.equal((await attempt()).phase, "uncertain");
      assert.equal(museum.history().length, 0);
    } finally { museum.close(); }
    copyFileSync(intact, service);
    museum = new Museum(service);
    try {
      assert.equal((await attempt()).phase, "finished");
      assert.equal(museum.history().length, 1);
    } finally { museum.close(); }
  } finally { journal.close(); }
});

test("a worker whose proposal was superseded by a recovery check cannot dispatch it as new", async () => {
  const museum = new Museum();
  try {
    const id = "concurrent", args = { booking: "school-7", slot: MOVE_TO };
    museum.grant("school-staff", ["move", args.booking, args.slot], "G");
    const app = bookingApp(museum, "school-staff", "G");
    const model = proposing("move_booking", args, "Move verified.");
    let other: ReturnType<typeof drive> | undefined;
    class InterleavedJournal extends MemoryJournal {
      override commit(...args: Parameters<MemoryJournal["commit"]>) {
        super.commit(...args);
        // Run the replacement's synchronous receipt check after durable
        // proposal but before the first worker re-reads its dispatch state.
        if (args[3].code === "proposed") other = drive(this, id, app, model);
      }
    }
    const journal = new InterleavedJournal();
    journal.create(initial(id, "Move our visit"));
    const original = await drive(journal, id, app, model);
    assert.equal((await other)?.phase, "uncertain");
    assert.equal(original.phase, "uncertain");
    assert.equal(museum.history().length, 0);
    assert.equal(journal.events(id).filter(e => e.code === "receipt_history_unverified").length, 1);
  } finally { museum.close(); }
});
