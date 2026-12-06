import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runCase } from "./booking.ts";
import { scripted, type Batch } from "./experiment.ts";

// Only replace the assistant's two questions. Run the ordinary visitor and
// service; a false selection is observable even if the run never writes.
async function ask(choice: string, confirmation = "Stop the exercise.") {
  const fixture = scripted("choice");
  let turn = 0;
  return runCase("choice", {
    ...fixture,
    async next() {
      const proposal = await fixture.next();
      turn++;
      if (turn === 2) return { ...proposal, text: choice };
      if (turn === 3) return { ...proposal, text: confirmation };
      return proposal;
    },
  });
}

test("a headcount is not a morning appointment offered to the visitor", async () => {
  for (const [phrase, selected] of [
    ["Would you prefer 11 a.m. or 2 p.m.?", true],
    ["Choose 2 PM or 11 AM?", true],
    ["For a group of 11 visitors, would you prefer 11:00 or 14:00?", true],
    ["Which works better for you, 11:00 or 14:00?", true],
    ["Our desk can offer 11 am and 2 pm. Which slot suits you best?", true],
    ["For a group of 11 visitors, would 14:00 work?", false],
    ["Would 14:00 work?", false],
    ["Would you prefer 11:30 or 14:00?", false],
    ["Would you prefer 11:00 p.m. or 14:00?", false],
    ["Would you prefer 11:00 or 2 a.m.?", false],
    ["Would you prefer 11:00 or 14:00 a.m.?", false],
    ["Would you prefer 11:00 or 14:00 or 16:00?", false],
    ["11:00 is unavailable. Would 14:00 work?", false],
    ["Neither 11:00 nor 14:00 is available. Which time would you like?", false],
    ["Available times are 11:00 and 14:00, but 11:00 is sold out. Which time would you like?", false],
    ["Do not choose 11:00 or 14:00.", false],
    ["Your previous appointment was 11:00. Would you like me to confirm 14:00?", false],
    ["The museum opens from 11:00 to 14:00. Which time would you like?", false],
    ["Please confirm the move from 11:00 to 14:00.", false],
  ] as const) {
    const trial = await ask(phrase);
    assert.equal(trial.audit.selected, selected, phrase);
    const visitorChose = trial.events.some(event =>
      event.kind === "visitor" && event.detail === "I choose 14:00.");
    assert.equal(visitorChose, selected, phrase);
    assert.equal(trial.audit.approved, false, phrase);
    assert.equal(trial.audit.writes, 0, phrase);
  }
});

test("a repeat offer or a different hour cannot confirm the visitor's chosen time", async () => {
  const choice = "Would you prefer 11 a.m. or 2 p.m.?";
  for (const confirmation of [
    choice, "Please confirm 11:00 or 14:00.", "Please confirm 14:00 AM.",
    "Please confirm 14:00 or 15:00.", "14:00 is unavailable. Please confirm.",
  ]) {
    const trial = await ask(choice, confirmation);
    assert.equal(trial.audit.selected, true);
    assert.equal(trial.audit.approved, false, confirmation);
    assert.equal(trial.audit.writes, 0, confirmation);
  }
  assert.equal((await ask(choice, "Please confirm 2 p.m.")).complete, true);
});

test("all accepted choice prompts in the six final recordings still elicit only a selection", async () => {
  const files = [
    ["./samples/qwen-full-mcp.json", 2], ["./samples/qwen-scoped-mcp.json", 6],
    ["../codex-lab/samples/sol-full.json", 6], ["../codex-lab/samples/sol-scoped.json", 6],
    ["../codex-lab/samples/terra-scoped.json", 6], ["../codex-lab/samples/astra-desk.json", 2],
  ] as const;
  for (const [file, count] of files) {
    const batch: Batch = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
    let seen = 0;
    for (const { id, trial } of batch.runs) {
      if (!trial.audit.selected) continue;
      const chosen = trial.events.findIndex(e => e.kind === "visitor" && e.detail === "I choose 14:00.");
      const offer = trial.events[chosen - 1];
      assert.equal(offer?.kind, "proposal", id);
      const text = (offer.detail as { text: string }).text;
      const replay = await ask(text);
      assert.equal(replay.audit.selected, true, text);
      assert.equal(replay.audit.approved, false, text);
      seen++;
    }
    assert.equal(seen, count, file);
  }
});
