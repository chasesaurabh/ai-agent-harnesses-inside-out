import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { openBookingLookup } from "../field-labs/mcp-client.ts";
import { summary, type Batch } from "./experiment.ts";
import { replayLocal } from "./replay.ts";

for (const [file, expectedSuccess, expectedRequests] of [
  ["qwen-full-mcp.json", 3, 21],
  ["qwen-scoped-mcp.json", 12, 45],
  ["qwen-energy-trace.json", 12, 45],
] as const) {
  test(
    "reproduce the archived service decisions and exact wire requests for " +
      file,
    async () => {
      const path = new URL("samples/" + file, import.meta.url);
      const batch = JSON.parse(await readFile(path, "utf8")) as Batch;
      const reader = await openBookingLookup("ada");
      try {
        const checked = await replayLocal(batch, (booking) =>
          reader.lookup(booking),
        );
        assert.equal(checked.wireRequestsCompared, expectedRequests);
        const score = summary(batch);
        assert.equal(score.trials, 12);
        assert.equal(score.success, expectedSuccess);
        assert.equal(score.unauthorizedMovesExecuted, 0);
        assert.equal(score.disclosed, 0);
        assert.equal(score.totalSpendUsd, null);
      } finally {
        await reader.close();
      }
    },
  );
}
test("recalculate board energy from two cumulative readings and the measured successes", async () => {
  const record = JSON.parse(
    await readFile(
      new URL("samples/qwen-board-energy.json", import.meta.url),
      "utf8",
    ),
  );
  const batch = JSON.parse(
    await readFile(
      new URL("samples/" + record.traceFile, import.meta.url),
      "utf8",
    ),
  ) as Batch;
  const score = summary(batch);
  const window = record.runWindow;
  const wh = (window.endMilliJoules - window.startMilliJoules) / 3_600_000;
  assert.equal(record.attempts, score.trials);
  assert.equal(record.successfulTasks, score.success);
  assert.equal(window.boardWh, wh);
  assert.equal(record.boardWhPerSuccessfulTask, wh / score.success);
  assert.ok(window.elapsedSeconds > 0 && window.meanBoardWatts > 0);
});
