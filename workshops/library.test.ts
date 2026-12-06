import assert from "node:assert/strict";
import test from "node:test";
import { drive, initial, MemoryJournal } from "../src/harness.ts";
import type { Model } from "../src/harness.ts";
import { Catalogue, DESK_TITLE, deskModel, libraryApp, runLibraryWorkshop } from "./library.ts";

test("the visitor chooses between two public editions and the published receipt names the chosen row", async () => {
  const result = await runLibraryWorkshop();
  assert.equal(result.clarification, "Choose an edition: 2018 (L-101), 2024 (L-102)");
  assert.equal(result.original, "L-102 (2024), West: 0 available.");
  assert.deepEqual(result.events, [
    [1, "model_attempt_reserved"], [1, "proposed"], [1, "observed"],
    [2, "model_attempt_reserved"], [2, "needs_input"], [2, "input_received"],
    [3, "model_attempt_reserved"], [3, "proposed"], [3, "observed"],
    [4, "model_attempt_reserved"], [4, "verified"],
  ]);
  assert.equal(result.stalePhase, "failed");
  assert.equal(result.staleReason, "unsupported_completion");
  assert.equal(result.refreshed, "L-102 (2024), West: 1 available.");
  assert.equal(result.catalogueListCalls, 1);
  assert.equal(result.admittedReads, 3);
});

test("knowing the identifier confers neither staff access nor a new assignment", async () => {
  for (const id of ["L-103", "L-201", "L-999"]) {
    const catalogue = new Catalogue(), log = new MemoryJournal();
    log.create(initial("desk", "Edition " + id));
    const end = await drive(log, "desk", libraryApp(catalogue, DESK_TITLE, "guest"), deskModel);
    assert.equal(end.phase, "failed");
    assert.equal(log.events("desk").at(-1)?.code, "edition_unavailable");
    assert.equal(catalogue.admittedReads, 0);
  }
  const catalogue = new Catalogue();
  assert.deepEqual(catalogue.options(DESK_TITLE, "archivist").map(item => item.id), ["L-101", "L-102", "L-103"]);
});

test("a plausible proposal for a different public edition is refused at dispatch", async () => {
  const catalogue = new Catalogue(), log = new MemoryJournal();
  log.create(initial("wrong", "Edition L-102"));
  const wrong: Model = () => ({ kind: "act", tool: "read_edition", args: { id: "L-101" } });
  const end = await drive(log, "wrong", libraryApp(catalogue, DESK_TITLE, "guest"), wrong);
  assert.equal(end.phase, "failed");
  assert.equal(log.events("wrong").at(-1)?.code, "wrong_edition");
  assert.equal(catalogue.admittedReads, 0);
});

test("unknown and extra fields are refused before an inventory read", () => {
  const c = new Catalogue();
  const [list, read] = libraryApp(c, DESK_TITLE, "guest").tools;
  assert.throws(() => list.execute({ title: "other" }, "op"), /bad_list_arguments/);
  assert.throws(() => read.execute({ id: "L-102", role: "archivist" }, "op", "Edition L-102"), /bad_read_arguments/);
  assert.throws(() => read.execute({ id: 102 }, "op", "Edition L-102"), /bad_read_arguments/);
  assert.equal(c.admittedReads, 0);
  assert.equal(c.listCalls, 0);
});

test("exactly matching words alone cannot establish availability", () => {
  const c = new Catalogue(), app = libraryApp(c, DESK_TITLE, "guest");
  const observation = { tool: "read_edition", operation: "r:1", value: c.read("L-102", DESK_TITLE, "guest") };
  const answer = "L-102 (2024), West: 0 available.";
  assert.equal(app.complete(answer, [], "Edition L-102"), false);
  assert.equal(app.complete(answer, [observation], "Edition L-101"), false);
  assert.equal(app.complete(answer, [observation], "Edition L-102"), true);
  // The count can return to the same value while the underlying observation is superseded.
  c.setCopies("L-102", 1);
  c.setCopies("L-102", 0);
  assert.equal(app.complete(answer, [observation], "Edition L-102"), false);
});
