import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { BookingClient, capacityDemo, openScenario } from "./capacity.ts";

function temporary(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "capacity-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

for (const first of ["ada", "ben"] as const) {
  test(`both see one seat and approve; ${first} commits first`, t => {
    const { museum } = openScenario(temporary(t));
    const second = first === "ada" ? "ben" : "ada";
    const winner = new BookingClient(museum, first);
    const loser = new BookingClient(museum, second);
    try {
      const before = loser.booking();
      for (const visitor of [winner, loser]) {
        assert.deepEqual(visitor.openings(), ["14:00"]);
        visitor.approve("move", "14:00", visitor.booking().revision);
      }
      assert.equal(winner.commit("move"), "moved");
      assert.equal(loser.commit("move"), "slot_unavailable");
      assert.deepEqual(loser.booking(), before);
      assert.deepEqual(winner.booking(), { slot: "14:00", revision: 2 });
      assert.equal(winner.commit("move"), "moved");
      assert.equal(loser.commit("move"), "slot_unavailable");
      assert.equal(winner.booking().revision, 2);
      assert.throws(() => loser.approve("move", winner.openings()[0], before.revision), /different terms/);
      assert.throws(() => loser.commit("new-option"), /No approval/);
      loser.approve("new-option", loser.openings()[0], before.revision);
      assert.equal(loser.commit("new-option"), "moved");
    } finally {
      winner.close();
      loser.close();
    }
  });
}

test("independent workers contend after both approvals; exactly one obtains the seat", async t => {
  const { museum } = openScenario(temporary(t));
  const workers = ["ada", "ben"].map(visitor => new Worker(new URL("./capacity-racer.ts", import.meta.url), {
    workerData: { museum, visitor },
  }));
  try {
    const observations = await Promise.all(workers.map(worker => once(worker, "message")));
    for (const [event] of observations) assert.deepEqual(event.openings, ["14:00"]);
    const results = Promise.all(workers.map(worker => once(worker, "message")));
    for (const worker of workers) worker.postMessage("commit");
    const outcomes = (await results).map(([event]) => event);
    assert.deepEqual(outcomes.map(result => result.outcome).sort(), ["moved", "slot_unavailable"]);
    assert.equal(outcomes.filter(result => result.booking.slot === "14:00").length, 1);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});

test("recovery reads the two ledgers independently; a failed return keeps the successful move", t => {
  const directory = temporary(t);
  const result = capacityDemo(directory);
  assert.deepEqual(result.race, { ada: "moved", ben: "slot_unavailable" });
  assert.equal(result.transportOutcome, "slot_unavailable");
  assert.equal(result.restoration, "slot_unavailable");
  assert.deepEqual(result.verified, {
    adaMuseum: { slot: "14:00", revision: 2 }, adaTransport: { slot: null, revision: 1 },
    benMuseum: { slot: "10:00", revision: 1 }, caseyMuseum: { slot: "09:00", revision: 2 },
    remainingMuseumOptions: ["11:00"],
  });
  assert.match(result.groupUpdate, /Museum confirmed at 14:00\. No transport reservation\. The approved return to 09:00 was declined/);
  const museum = new BookingClient(join(directory, "museum.sqlite"), "ada");
  const ride = new BookingClient(join(directory, "transport.sqlite"), "ada");
  try {
    assert.equal(museum.commit("visitor-move"), "moved");
    assert.equal(museum.commit("restore-original"), "slot_unavailable");
    assert.equal(ride.commit("arrange-ride"), "slot_unavailable");
    assert.throws(() => ride.commit("visitor-move"), /No approval/);
    assert.deepEqual(museum.booking(), result.verified.adaMuseum);
    assert.deepEqual(ride.booking(), result.verified.adaTransport);
  } finally {
    museum.close();
    ride.close();
  }
});

test("a stale authorization cannot change a newer booking and an old receipt cannot apply it again", t => {
  const { museum } = openScenario(temporary(t));
  const ada = new BookingClient(museum, "ada");
  try {
    assert.throws(() => ada.approve("same-time", "09:00", 1), /already at the requested time/);
    ada.approve("move", "14:00", 1);
    ada.approve("older-choice", "11:00", 1);
    assert.equal(ada.commit("move"), "moved");
    assert.equal(ada.commit("older-choice"), "booking_changed");
    assert.throws(() => ada.approve("old-display", "09:00", 1), /Refresh/);
    ada.approve("fresh-return", "09:00", 2);
    assert.equal(ada.commit("fresh-return"), "moved");
    assert.equal(ada.commit("move"), "moved");
    assert.deepEqual(ada.booking(), { slot: "09:00", revision: 3 });
  } finally {
    ada.close();
  }
});
