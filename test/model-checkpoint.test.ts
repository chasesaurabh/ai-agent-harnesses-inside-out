import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { abandonModelAttempt, assemble, drive, initial, pendingQuestion, SqliteJournal, supplyInput } from "../src/harness.ts";
import type { Application, Request } from "../src/harness.ts";

const app: Application = { tools: [], complete: () => true };
const finish = (answer: string) => ({ kind: "finish", answer });

async function withDatabase(run: (open: () => SqliteJournal, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "model-checkpoint-"));
  const path = join(dir, "runs.sqlite");
  try {
    await run(() => new SqliteJournal(path), path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("provider errors are charged across database reopens, including the final turn", async () => {
  await withDatabase(async (open) => {
    const first = open();
    first.create(initial("budget", "Plan a visit", 2));
    first.close();
    let calls = 0;
    for (let i = 1; i <= 3; i++) {
      const journal = open();
      try {
        const attempt = drive(journal, "budget", app, (request) => {
          calls++;
          const row = journal.read("budget");
          assert.equal(request.turn, calls);
          assert.equal(row.state.phase, "model_pending");
          assert.equal(row.state.turn, calls);
          assert.deepEqual(assemble(row.state, app), request);
          assert.equal(journal.events("budget").at(-1)?.code, "model_attempt_reserved");
          throw Error("provider unavailable");
        });
        if (i <= 2) await assert.rejects(attempt, /provider unavailable/);
        else assert.equal((await attempt).phase, "failed");
        assert.equal(journal.read("budget").state.phase, i === 1 ? "ready" : "failed");
        assert.equal(journal.events("budget").at(-1)?.code, "model_error");
      } finally {
        journal.close();
      }
    }
    assert.equal(calls, 2);
  });
});

test("a process lost inside the only model call leaves one charged attempt", async () => {
  await withDatabase(async (open, path) => {
    const first = open();
    first.create(initial("crash", "Plan a visit", 1));
    first.close();
    const moduleUrl = new URL("../src/harness.ts", import.meta.url).href;
    const program = `
      import { drive, SqliteJournal } from ${JSON.stringify(moduleUrl)};
      await drive(new SqliteJournal(process.argv[1]), "crash", { tools: [] }, () => process.exit(73));
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", program, path]);
    assert.equal(child.status, 73, child.stderr.toString());
    const replacement = open();
    try {
      const noCall = () => assert.fail("must not dispatch");
      const outstanding = await drive(replacement, "crash", app, noCall);
      assert.equal(outstanding.phase, "model_pending");
      assert.equal(outstanding.turn, 1);
      assert.equal(abandonModelAttempt(replacement, "crash", 1).phase, "failed");
      assert.equal((await drive(replacement, "crash", app, noCall)).turn, 1);
      assert.deepEqual(replacement.events("crash").map(e => e.code),
        ["model_attempt_reserved", "model_outcome_unknown"]);
    } finally {
      replacement.close();
    }
  });
});

test("taking over an unresolved attempt fences its late reply and charges the replacement", async () => {
  await withDatabase(async (open) => {
    const owner = open(), replacement = open();
    let release!: (reply: unknown) => void;
    const held = new Promise<unknown>(resolve => { release = resolve; });
    try {
      owner.create(initial("handoff", "Plan a visit", 2));
      const original = drive(owner, "handoff", app, () => held);
      const blocked = await drive(replacement, "handoff", app, () => assert.fail("duplicate send"));
      assert.equal(blocked.phase, "model_pending");
      assert.throws(() => abandonModelAttempt(replacement, "handoff", 2), /model_attempt_changed/);
      assert.equal(abandonModelAttempt(replacement, "handoff", 1).phase, "ready");
      const done = await drive(replacement, "handoff", app, req => {
        assert.equal(req.turn, 2);
        return finish("new result");
      });
      assert.equal(done.message, "new result");
      release(finish("obsolete result"));
      await assert.rejects(original, /checkpoint changed/);
      assert.equal(owner.read("handoff").state.message, "new result");
      assert.deepEqual(owner.events("handoff").map(e => e.code),
        ["model_attempt_reserved", "model_outcome_unknown", "model_attempt_reserved", "verified"]);
    } finally {
      release(finish("obsolete result"));
      owner.close();
      replacement.close();
    }
  });
});

test("the same answer resolves opposite clarification questions differently after restart", async () => {
  await withDatabase(async (open) => {
    const assignment = "Change my visit";
    for (const direction of ["earlier", "later"]) {
      const question = `Move the visit ${direction}?`;
      let journal = open();
      try {
        journal.create(initial(direction, assignment));
        const prompt = pendingQuestion(await drive(journal, direction, app, () => ({ kind: "wait", question })));
        journal.close(); journal = open();
        supplyInput(journal, direction, prompt.id, "Yes");
        journal.close(); journal = open();
        const result = await drive(journal, direction, app, (r: Request) => {
          assert.deepEqual(r.messages, [
            {role: "user", content: assignment}, {role: "assistant", content: question},
            {role: "user", content: "Yes"},
          ]);
          assert.equal(r.question, assignment + "\nYes");
          return finish(r.messages[1].content.includes("earlier") ? "earlier" : "later");
        });
        assert.equal(result.message, direction);
        assert.doesNotMatch(JSON.stringify(journal.events(direction)), /Would you like|Yes/);
      } finally {
        journal.close();
      }
    }
  });
});

test("a legacy waiting checkpoint keeps its user text and the remaining question", async () => {
  await withDatabase(async (open) => {
    const journal = open();
    try {
      const legacy = initial("legacy", "Change my visit\nYes");
      legacy.phase = "waiting";
      legacy.turn = 2;
      legacy.message = "Which day?";
      journal.create(legacy);
      supplyInput(journal, "legacy", pendingQuestion(journal.read("legacy").state).id, "Friday");
      const later = await drive(journal, "legacy", app, () => ({ kind: "wait", question: "Which time?" }));
      supplyInput(journal, "legacy", pendingQuestion(later).id, "14:00");
      await drive(journal, "legacy", app, (request) => {
        assert.deepEqual(request.messages, [
          {role: "user", content: "Change my visit\nYes"},
          {role: "assistant", content: "Which day?"}, {role: "user", content: "Friday"},
          {role: "assistant", content: "Which time?"}, {role: "user", content: "14:00"},
        ]);
        return finish("Friday at 14:00");
      });
    } finally {
      journal.close();
    }
  });
});

test("redelivery after restart cannot answer the next question", async () => {
  await withDatabase(async open => {
    let journal = open();
    try {
      const id = "party";
      journal.create(initial(id, "Change my visit"));
      const ask = (question: string) => drive(journal, id, app, () => ({ kind: "wait", question }));
      const first = pendingQuestion(await ask("Would you like an earlier visit?"));
      supplyInput(journal, id, first.id, "Yes");
      const ride = pendingQuestion(await ask("Should I look for a return ride?"));
      assert.notEqual(first.id, ride.id);
      journal.close(); journal = open();
      const before = journal.read(id);
      assert.deepEqual(pendingQuestion(before.state), ride);
      supplyInput(journal, id, first.id, "Yes");
      assert.throws(() => supplyInput(journal, id, first.id, "No"), /answer_conflict/);
      assert.throws(() => supplyInput(journal, id, "another-run:question:2", "Yes"), /wrong_question/);
      assert.deepEqual(journal.read(id), before);
      supplyInput(journal, id, ride.id, "No");
      assert.equal(journal.events(id).filter(event => event.code === "input_received").length, 2);
      assert.deepEqual(assemble(journal.read(id).state, app).messages.slice(-2),
        [{ role: "assistant", content: ride.text }, { role: "user", content: "No" }]);
    } finally { journal.close(); }
  });
});
