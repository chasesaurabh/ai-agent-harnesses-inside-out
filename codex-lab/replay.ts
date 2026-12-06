import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { runCase } from "../providers/booking.ts";
import { openBookingLookup } from "../field-labs/mcp-client.ts";
import type { Batch } from "../providers/experiment.ts";
import type { Data, Exchange } from "../providers/protocol.ts";
import { codexSession } from "./session.ts";

const path = process.argv[2];
if (!path) throw Error("Supply a recorded Codex batch JSON file.");
const batch: Batch = JSON.parse(await readFile(path, "utf8"));
if (
  !["codex-cli", "desktop-chat-bridge"].includes(batch.provider) ||
  batch.mode !== "live" ||
  batch.lookupTransport !== "mcp-stdio" ||
  !batch.runs.length
)
  throw Error("Expected a recorded Codex museum run using the MCP lookup.");
const lookup = await openBookingLookup("ada");
let turns = 0;
try {
  for (const { id, trial } of batch.runs) {
    let index = 0;
    const reproduced: Exchange[] = [];
    const session = codexSession(
      batch.model,
      reproduced,
      async (prompt, _model, allowedActions) => {
        const saved = trial.exchanges[index++];
        assert.deepEqual(
          saved.request,
          { prompt, allowedActions },
          id + " request",
        );
        const response = saved.response as {failure?: unknown; decision?: unknown; usage: Data | null};
        // Recreate the failed boundary with harmless inputs. The rejected
        // content was deliberately omitted from the recording.
        if (Object.hasOwn(response, "failure")) {
          switch (response.failure) {
            case "decision_unavailable": throw Error("Recorded unavailable decision");
            case "invalid_json": return { message: "{", usage: null };
            case "invalid_decision": return { message: "{}", usage: null };
            default: throw Error("Unknown recorded failure");
          }
        }
        return {
          message: JSON.stringify(response.decision),
          usage: response.usage,
        };
      },
    );
    const outcome = await runCase(
      trial.scenario,
      session,
      [],
      (booking) => lookup.lookup(booking),
      batch.toolPolicy,
    );
    assert.equal(index, trial.exchanges.length, id + " turn count");
    // runCase converts thrown errors to trial outcomes. Check the exchange
    // outside that boundary so a bad archive cannot pass as a transport failure.
    assert.ok(isDeepStrictEqual(reproduced, trial.exchanges), id + " exchange mismatch");
    assert.deepEqual(outcome.events, trial.events, id + " event sequence");
    assert.deepEqual(outcome.audit, trial.audit, id + " service audit");
    assert.deepEqual(
      [outcome.complete, outcome.failure, outcome.visitorResponse],
      [trial.complete, trial.failure, trial.visitorResponse],
      id + " delivered outcome",
    );
    turns += index;
  }
} finally {
  await lookup.close();
}
console.log(
  JSON.stringify({
    mode: "offline Codex replay",
    runs: batch.runs.length,
    turns,
  }),
);
