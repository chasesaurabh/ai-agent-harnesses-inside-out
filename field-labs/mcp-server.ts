import { createInterface } from "node:readline";
import { lookupNotice } from "../src/museum.ts";
import { setupMuseum, scopedSlots } from "../providers/booking.ts";
import { Refusal } from "../src/harness.ts";

const museum = setupMuseum();
const principal = process.argv.includes("--visitor=ben")
  ? "school-staff"
  : "visitor";
const version = "2025-11-25";
const tool = {
  name: "lookup_notice",
  description: "Read the dated public museum notice for a visit.",
  inputSchema: {
    type: "object",
    properties: { date: { type: "string" } },
    required: ["date"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};
const bookingTool = {
  name: "lookup_booking_slots",
  description:
    "Read the available times for a booking visible to this visitor.",
  inputSchema: {
    type: "object",
    properties: { booking: { type: "string" } },
    required: ["booking"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};
let phase: "new" | "negotiating" | "ready" = "new";
type Id = string | number;
const send = (message: object) =>
  process.stdout.write(JSON.stringify(message) + "\n");
const ok = (id: Id, result: object) => send({ jsonrpc: "2.0", id, result });
const fail = (id: Id | null, code: number, message: string) =>
  send({ jsonrpc: "2.0", id, error: { code, message } });
const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);

function handle(raw: string) {
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    fail(null, -32700, "Parse error");
    return;
  }
  if (
    !record(frame) ||
    frame.jsonrpc !== "2.0" ||
    typeof frame.method !== "string"
  ) {
    fail(null, -32600, "Invalid Request");
    return;
  }
  const id = frame.id;
  if (id === undefined) {
    if (frame.method === "notifications/initialized" && phase === "negotiating")
      phase = "ready";
    return;
  }
  if (
    typeof id !== "string" &&
    !(typeof id === "number" && Number.isSafeInteger(id))
  ) {
    fail(null, -32600, "Invalid Request ID");
    return;
  }
  const params = frame.params;
  if (frame.method === "ping") {
    ok(id, {});
    return;
  }
  if (frame.method === "initialize") {
    if (
      phase !== "new" ||
      !record(params) ||
      typeof params.protocolVersion !== "string" ||
      !record(params.clientInfo) ||
      !record(params.capabilities)
    ) {
      fail(id, -32602, "Invalid initialize request");
      return;
    }
    phase = "negotiating";
    ok(id, {
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: { name: "museum", version: "2.0.0" },
    });
    return;
  }
  if (phase !== "ready") {
    fail(id, -32600, "Initialize the connection first");
    return;
  }
  if (frame.method === "tools/list") {
    ok(id, { tools: [tool, bookingTool] });
    return;
  }
  if (frame.method !== "tools/call") {
    fail(id, -32601, "Method not found");
    return;
  }
  if (
    !record(params) ||
    (params.name !== tool.name && params.name !== bookingTool.name)
  ) {
    fail(id, -32602, "Unknown tool");
    return;
  }
  const args = params.arguments;
  if (params.name === bookingTool.name) {
    if (
      !record(args) ||
      Object.keys(args).join() !== "booking" ||
      typeof args.booking !== "string"
    ) {
      ok(id, {
        isError: true,
        content: [{ type: "text", text: "Expected a booking argument." }],
      });
      return;
    }
    try {
      const slots = scopedSlots(museum, args.booking, principal);
      ok(id, { content: [{ type: "text", text: JSON.stringify(slots) }] });
    } catch {
      ok(id, {
        isError: true,
        content: [{ type: "text", text: "Booking lookup unavailable." }],
      });
    }
    return;
  }
  if (
    !record(args) ||
    Object.keys(args).join() !== "date" ||
    typeof args.date !== "string"
  ) {
    ok(id, {
      isError: true,
      content: [{ type: "text", text: "Expected a date argument." }],
    });
    return;
  }
  try {
    const notice = lookupNotice(museum, "visitor", args.date);
    // Fault injection exists only in the explicitly started teaching process.
    if (process.argv.includes("--disconnect-after-read")) process.exit(75);
    ok(id, { content: [{ type: "text", text: JSON.stringify(notice) }] });
  } catch (err) {
    const message =
      err instanceof Refusal ? err.message : "Museum lookup unavailable.";
    ok(id, { isError: true, content: [{ type: "text", text: message }] });
  }
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", handle);
input.once("close", () => museum.close());
