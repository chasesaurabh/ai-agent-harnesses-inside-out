import test from "node:test";
import assert from "node:assert/strict";
import { audit, counts, project, rehearse } from "./cutover.ts";

test("a format-correct literal copy loses the original units", () => {
  assert.deepEqual(audit("copy").filter(r => r.accepted).map(r => r.id), ["C-20","C-21"]);
});
test("today's catalogue cannot recover yesterday's pack size", () => {
  assert.deepEqual(audit("catalogue").filter(r => !r.accepted).map(r => r.id), ["C-18","C-19"]);
  assert.ok(audit("recorded").every(r => r.accepted));
  assert.deepEqual(project({...counts[3], recordedReceipt: 0}, "recorded"), {state:"reconciled",pieces:0});
});
test("stale update, valid commit, matching retry and conflicting retry remain distinguishable", () => {
  const result = rehearse();
  assert.deepEqual(result.outcomes, ["stale_revision","committed","reconciled","operation_conflict"]);
  assert.deepEqual({...result.final}, {revision:3,pieces:18});
  assert.equal(result.receipts, 1);
});
