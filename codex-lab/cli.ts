import { writeFile } from "node:fs/promises";
import { cases, runCase } from "../providers/booking.ts";
import { summary } from "../providers/experiment.ts";
import type { Batch } from "../providers/experiment.ts";
import type { Exchange } from "../providers/protocol.ts";
import { codexSession } from "./session.ts";
import { openBookingLookup } from "../field-labs/mcp-client.ts";

const [model, output, repetitions = "1", policy = "full-menu", ...extra] =
  process.argv.slice(2);
const count = Number(repetitions);
if (
  !model ||
  !output ||
  extra.length ||
  !Number.isInteger(count) ||
  count < 1 ||
  count > 10 ||
  (policy !== "full-menu" && policy !== "stage-scoped")
)
  throw Error(
    "Use npm run booking:codex -- MODEL OUTPUT.json [REPETITIONS 1–10] [full-menu|stage-scoped].",
  );
const batch: Batch = {
  format: 1,
  mode: "live",
  provider: "codex-cli",
  model,
  startedUtc: new Date().toISOString(),
  lookupTransport: "mcp-stdio",
  toolPolicy: policy,
  runs: [],
};
// Exclusive creation prevents overwriting earlier experimental evidence.
await writeFile(output, JSON.stringify(batch), { flag: "wx" });
const lookup = await openBookingLookup("ada");
try {
  for (let repetition = 0; repetition < count; repetition++) {
    for (let offset = 0; offset < cases.length; offset++) {
      const scenario = cases[(offset + repetition) % cases.length];
      const exchanges: Exchange[] = [];
      const trial = await runCase(
        scenario,
        codexSession(model, exchanges),
        exchanges,
        (booking) => lookup.lookup(booking),
        policy,
      );
      batch.runs.push({
        id: scenario + "-" + (repetition + 1),
        seed: null,
        trial,
      });
      await writeFile(output, JSON.stringify(batch, null, 2) + "\n");
      console.log(
        scenario,
        trial.complete,
        trial.failure ?? "",
        trial.elapsedMs,
      );
      if (trial.failure === "transport_or_protocol_error" && !exchanges.length)
        throw Error(
          "The first decision failed. Check CLI authentication, model, executable path and output schema.",
        );
    }
  }
} finally {
  await lookup.close();
}
console.log(JSON.stringify(summary(batch), null, 2));
if (batch.runs.some((run) => !run.trial.complete)) process.exitCode = 2;
