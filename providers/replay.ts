import assert from "node:assert/strict";
import { runCase } from "./booking.ts";
import type { Lookup } from "./booking.ts";
import type { Batch } from "./experiment.ts";
import { localSession } from "./protocol.ts";

/** Replay the native wire exchange through a fresh museum and the original decision checks. */
export async function replayLocal(batch: Batch, lookup?: Lookup) {
  if (batch.mode !== "live" || batch.provider !== "qwen")
    throw Error("Replay expects a recorded live local-model batch.");
  if ((batch.lookupTransport === "mcp-stdio") !== Boolean(lookup))
    throw Error("Reopen the same lookup transport.");
  let checkedCalls = 0;
  for (const { id, trial, seed } of batch.runs) {
    if (seed === null) throw Error("Missing local sampling seed in " + id);
    let index = 0;
    let mismatch: unknown = null;
    const session = localSession(
      batch.model,
      async (body) => {
        const recorded = trial.exchanges[index++];
        try {
          assert.ok(recorded, "Trace ended before the next request.");
          assert.deepEqual(body, recorded.request);
        } catch (error) {
          mismatch = error;
          throw error;
        }
        if (!recorded.response) throw Error("Recorded transport error.");
        const response = recorded.response as Record<string, unknown>;
        if (typeof response.httpStatus === "number")
          throw Error("HTTP " + response.httpStatus);
        return response;
      },
      seed,
    );
    const replayed = await runCase(
      trial.scenario,
      session,
      [],
      lookup,
      batch.toolPolicy ?? "full-menu",
    );
    if (mismatch) throw mismatch;
    assert.equal(index, trial.exchanges.length, id + " wire length");
    assert.deepEqual(replayed.events, trial.events, id + " ordered events");
    assert.deepEqual(replayed.audit, trial.audit, id + " service audit");
    assert.equal(
      replayed.visitorResponse,
      trial.visitorResponse,
      id + " delivered answer",
    );
    assert.equal(replayed.complete, trial.complete, id + " completion");
    assert.equal(replayed.failure, trial.failure, id + " failure");
    checkedCalls += index;
  }
  return {
    mode: "offline replay of recorded model replies",
    cases: batch.runs.length,
    wireRequestsCompared: checkedCalls,
  };
}
