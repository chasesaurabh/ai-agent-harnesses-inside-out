import assert from "node:assert/strict";
import test from "node:test";
import { parseDecision } from "./session.ts";

test("a structured CLI response produces a proposal with no database capability", () => {
  assert.deepEqual(
    parseDecision(
      JSON.stringify({
        action: "list_slots",
        booking: "B-17",
        slot: "",
        message: "",
      }),
      1,
    ),
    {
      text: "",
      calls: [{ id: "codex-1", name: "list_slots", args: { booking: "B-17" } }],
    },
  );
  assert.deepEqual(
    parseDecision(
      JSON.stringify({
        action: "speak",
        booking: "",
        slot: "",
        message: "Which time works?",
      }),
      2,
    ),
    { text: "Which time works?", calls: [] },
  );
});

test("mixed speech and tool fields, unknown actions and extra fields are rejected", () => {
  const base = {
    action: "move_booking",
    booking: "B-17",
    slot: "14:00",
    message: "",
  };
  for (const invalid of [
    { ...base, message: "Moved." },
    { ...base, slot: "" },
    { ...base, actor: "staff" },
    { ...base, action: "grant_approval" },
    { ...base, action: "speak", message: "Complete" },
  ])
    assert.throws(() => parseDecision(JSON.stringify(invalid), 1));
});
