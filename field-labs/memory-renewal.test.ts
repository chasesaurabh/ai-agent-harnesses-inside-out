import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { memoryDemo } from "./demos.ts";
import { VisitorMemory } from "./memory.ts";

const consent = { kind: "preference", consent: true } as const;
const original = { key: "language", value: "English", source: "visit-1", expires: 5 };
const renewal = { key: "language", value: "Spanish", source: "visit-2" };

test("fresh consent at logical expiry replaces only the matching memory", () => {
  const db = new VisitorMemory(":memory:");
  try {
    db.remember("ada", consent, original, 1);
    db.remember("ada", {kind:"assignment", job:"today"}, renewal, 1);
    db.remember("ben", consent, renewal, 1);
    const [old] = db.inspect("ada", "next", 4);
    assert.throws(() => db.remember("ada", consent, renewal, 4), /already active/);
    assert.deepEqual(db.inspect("ada", "next", 4), [old]);
    assert.deepEqual(db.inspect("ada", "next", 5), []);
    assert.throws(() => db.remember("ada", {...consent, consent:false}, renewal, 5), /opt-in/);
    db.remember("ada", consent, renewal, 5);
    const [fresh] = db.inspect("ada", "next", 5);
    assert.notEqual(fresh.id, old.id);
    assert.equal(fresh.revision, 1);
    assert.equal(fresh.value, renewal.value);
    assert.equal(fresh.source, renewal.source);
    assert.equal(fresh.expires, null);
    assert.throws(() => db.correct("ada", "", original.key, old, "retry", "old form", 5), /matching/);
    assert.equal(db.forget("ada", "", original.key, old), false);
    assert.throws(() => db.remember("ada", consent, original, 5), /invalid lifetime/);
    assert.throws(() => db.remember("ada", consent, renewal, 6), /already active/);
    assert.deepEqual(db.inspect("ada", "next", 6), [fresh]);
    assert.equal(db.inspect("ada", "today", 6).length, 2);
    assert.equal(db.inspect("ben", "today", 6).length, 1);
  } finally { db.close(); }
});

test("an interrupted replacement rolls back the removal of the expired row", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-rollback-"));
  const file = join(dir, "notes.sqlite");
  const db = new VisitorMemory(file);
  const audit = new DatabaseSync(file);
  try {
    db.remember("ada", consent, original, 1);
    const [old] = db.inspect("ada", "", 1);
    audit.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'interrupted'); END;");
    assert.throws(() => db.remember("ada", consent, renewal, 6), /interrupted/);
    assert.deepEqual({...audit.prepare("SELECT id,value,expires FROM notes").get()}, {id:old.id,value:"English",expires:5});
    audit.exec("DROP TRIGGER fail_insert");
    db.remember("ada", consent, renewal, 6);
    assert.notEqual(db.inspect("ada", "", 6)[0].id, old.id);
  } finally {
    audit.close();
    db.close();
    rmSync(dir, {recursive:true, force:true});
  }
});

test("two writers renewing before cleanup leave only the first committed consent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-writers-"));
  const file = join(dir, "notes.sqlite");
  const db = new VisitorMemory(file);
  const workers: Worker[] = [];
  try {
    db.remember("ada", consent, original, 1);
    const [old] = db.inspect("ada", "", 1);
    const source = `
      const {parentPort,workerData} = require("node:worker_threads");
      (async () => {
        const {VisitorMemory} = await import(workerData.moduleUrl);
        const db = new VisitorMemory(workerData.file);
        parentPort.once("message", () => {
          try {
            db.remember("ada", workerData.consent, workerData.note, 6);
            parentPort.postMessage("committed");
          } catch (error) {
            parentPort.postMessage(error.message);
          } finally { db.close(); }
        });
        parentPort.postMessage("ready");
      })();`;
    for (const value of ["Spanish", "French"]) {
      workers.push(new Worker(source, {eval:true, workerData:{
        file, consent, note:{...renewal, value}, moduleUrl:new URL("./memory.ts", import.meta.url).href,
      }}));
    }
    const ready = await Promise.all(workers.map(worker => once(worker, "message")));
    assert.deepEqual(ready, [["ready"], ["ready"]]);
    const results = Promise.all(workers.map(worker => once(worker, "message")));
    for (const worker of workers) worker.postMessage("renew");
    const outcomes = (await results).map(([message]) => message);
    assert.equal(outcomes.filter(result => result === "committed").length, 1);
    assert.match(outcomes.find(result => result !== "committed"), /already active/);
    const [winner] = db.inspect("ada", "", 6);
    assert.equal(winner.value, ["Spanish", "French"][outcomes.indexOf("committed")]);
    assert.equal(winner.revision, 1);
    assert.notEqual(winner.id, old.id);
    assert.equal(db.forget("ada", "", original.key, old), false);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
    db.close();
    rmSync(dir, {recursive:true, force:true});
  }
});

test("the reader's field lab renews the party size before cleanup", () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-demo-"));
  try {
    const result = memoryDemo(dir);
    const old = result.firstAssignment.find(row => row.key === "party-size")!;
    assert.equal(old.value, "3");
    assert.equal(result.atExpiryBeforeCleanup.some(row => row.key === "party-size"), false);
    assert.equal(result.renewedPartySize.value, "4");
    assert.notEqual(result.renewedPartySize.id, old.id);
    assert.equal(result.staleDeletion, false);
    assert.equal(result.expired, 1);
    assert.deepEqual(result.afterDeletion, []);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
