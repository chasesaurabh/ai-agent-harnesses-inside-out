import { randomUUID } from "node:crypto";
import { reserveEvidence } from "../research/evidence.ts";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { cases, runCase } from "./booking.ts";
import { localEndpoint, liveSession } from "./protocol.ts";
import type { Exchange } from "./protocol.ts";
import { scripted, summary } from "./experiment.ts";
import type { Batch, Charges } from "./experiment.ts";
import { replayLocal } from "./replay.ts";

const args = process.argv.slice(2);
function option(name: string) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--"))
    throw Error("Missing value after " + name);
  args.splice(i, 2);
  return value;
}
const output = option("--out"),
  repeats = Number(option("--repeats") ?? 1),
  costs = option("--charges");
const mcpIndex = args.indexOf("--mcp"),
  useMcp = mcpIndex !== -1;
if (useMcp) args.splice(mcpIndex, 1);
const scopedIndex = args.indexOf("--stage-scoped"),
  policy = scopedIndex === -1 ? "full-menu" : "stage-scoped";
if (scopedIndex !== -1) args.splice(scopedIndex, 1);
const [mode, provider, model] = args;
if (mode === "replay" && args.length === 2) {
  const experiment = JSON.parse(await readFile(provider, "utf8")) as Batch;
  const client =
    experiment.lookupTransport === "mcp-stdio"
      ? await (
          await import("../field-labs/mcp-client.ts")
        ).openBookingLookup("ada")
      : null;
  try {
    console.log(
      JSON.stringify(
        await replayLocal(
          experiment,
          client ? (booking) => client.lookup(booking) : undefined,
        ),
        null,
        2,
      ),
    );
  } finally {
    if (client) await client.close();
  }
} else if (mode === "report" && args.length === 2) {
  const experiment = JSON.parse(await readFile(provider, "utf8")) as Batch;
  const charges = costs
    ? (JSON.parse(await readFile(costs, "utf8")) as Charges)
    : undefined;
  console.log(JSON.stringify(summary(experiment, charges), null, 2));
} else {
  if (
    !(
      (mode === "scripted" && args.length === 1) ||
      (mode === "live" && args.length === 3 && provider === "qwen")
    ) ||
    !Number.isInteger(repeats) ||
    repeats < 1 ||
    repeats > 30 ||
    costs
  ) {
    throw Error(
      "Use scripted, live qwen <model-id>, or report <trace-file>. Options: --out FILE, --repeats 1..30, --mcp, --stage-scoped; report accepts --charges FILE.",
    );
  }
  if (mode === "live") localEndpoint(process.env);
  const batch: Batch = {
    format: 1,
    mode,
    provider: provider ?? "scripted",
    model: model ?? "fixed synthetic script",
    startedUtc: new Date().toISOString(),
    lookupTransport: useMcp ? "mcp-stdio" : "in-process",
    toolPolicy: policy,
    runs: [],
  };
  const destination = output ?? (mode === "live" ? join(".work", "booking-" + randomUUID() + ".json") : undefined);
  const evidence = destination ? await reserveEvidence(destination, batch, cases.length * repeats) : undefined;
  if (destination) console.error("Recording booking study at", destination);
  // The optional stdio module is loaded only by readers selecting that transport.
  const client = useMcp
    ? await (
        await import("../field-labs/mcp-client.ts")
      ).openBookingLookup("ada")
    : null;
  try {
    for (let repetition = 0; repetition < repeats; repetition++) {
      for (let offset = 0; offset < cases.length; offset++) {
        const scenario = cases[(offset + repetition) % cases.length];
        const exchanges: Exchange[] = [];
        const seed = 17 + repetition;
        const session =
          mode === "live"
            ? liveSession(model, exchanges, seed)
            : scripted(scenario);
        const trial = await runCase(
          scenario,
          session,
          exchanges,
          client ? (booking) => client.lookup(booking) : undefined,
          policy,
        );
        const record = { id: scenario + "-" + (repetition + 1), seed, trial };
        batch.runs.push(record);
        await evidence?.trial(record);
      }
    }
  } finally {
    if (client) await client.close();
  }
  await evidence?.finish(batch);
  console.log(JSON.stringify(summary(batch), null, 2));
  if (batch.runs.some((r) => !r.trial.complete)) process.exitCode = 2;
}
