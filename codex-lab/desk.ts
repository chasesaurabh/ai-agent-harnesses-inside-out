/** A human-operated bridge for a coding assistant whose decisions arrive in a chat. */
import { createInterface } from "node:readline/promises";
import { reserveEvidence } from "../research/evidence.ts";
import { stdin, stdout } from "node:process";
import { cases, runCase } from "../providers/booking.ts";
import { openBookingLookup } from "../field-labs/mcp-client.ts";
import type { Exchange } from "../providers/protocol.ts";
import type { Batch } from "../providers/experiment.ts";
import { summary } from "../providers/experiment.ts";
import { codexSession } from "./session.ts";

const [model, output] = process.argv.slice(2);
if (!model || !output)
  throw Error(
    "Supply the selected model label and a new filename for the recording.",
  );
const batch: Batch = {
  format: 1,
  mode: "live",
  provider: "desktop-chat-bridge",
  model,
  startedUtc: new Date().toISOString(),
  lookupTransport: "mcp-stdio",
  toolPolicy: "full-menu",
  runs: [],
};
const evidence = await reserveEvidence(output, batch, cases.length);
const lookup = await openBookingLookup("ada");
const terminal = createInterface({
  input: stdin,
  output: stdout,
  terminal: false,
});
const inputClosed = new AbortController();
terminal.once("close", () => inputClosed.abort());
try {
  for (const scenario of cases) {
    const exchanges: Exchange[] = [];
    const session = codexSession(
      model,
      exchanges,
      async (prompt, _model, allowedActions) => {
        console.log(
          "\nNEXT TURN\n" +
            prompt +
            "\nPermitted decisions: " +
            allowedActions.join(", "),
        );
        const message = await terminal.question(
          "Enter one JSON object with string fields action, booking, slot, message.\n",
          { signal: inputClosed.signal },
        );
        return { message, usage: null };
      },
    );
    const trial = await runCase(
      scenario,
      session,
      exchanges,
      (booking) => lookup.lookup(booking),
      "full-menu",
    );
    const record = { id: scenario + "-1", seed: null, trial };
    batch.runs.push(record);
    await evidence.trial(record);
  }
} finally {
  terminal.close();
  await lookup.close();
}
await evidence.finish(batch);
console.log(JSON.stringify(summary(batch), null, 2));
if (batch.runs.some((run) => !run.trial.complete)) process.exitCode = 2;
