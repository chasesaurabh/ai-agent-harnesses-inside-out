import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { Museum } from "../src/museum.ts";
import { planVisit, holidayLeads } from "./planning.ts";
import { VisitorMemory } from "./memory.ts";
import { SiteWorkspace } from "./workspace.ts";
import { digestOf, pauseVisit, resumeVisit, runtimeB } from "./portable.ts";
import {
  mcpDemo,
  MuseumConnection,
  openBookingLookup,
  readNoticeResult,
} from "./mcp-client.ts";
import {
  memoryDemo,
  planningDemo,
  portableDemo,
  workspaceDemo,
} from "./demos.ts";
import { localProcessEnv } from "./process-env.ts";
function temporary(t: { after(fn: () => void): void }) {
  const root = resolve(tmpdir());
  const dir = mkdtempSync(join(root, "museum-field-test-"));
  t.after(() => {
    const rel = relative(root, dir);
    if (!isAbsolute(rel) && /^museum-field-test-[\w-]+$/.test(rel))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}
test("local subprocesses receive OS variables without inheriting parent provider credentials or injected startup options", () => {
  assert.deepEqual(
    localProcessEnv({
      Path: "tools",
      TMP: "temp",
      EXAMPLE_PROVIDER_KEY: "synthetic",
      NODE_OPTIONS: "synthetic",
      GIT_DIR: "unrelated",
      npm_config_userconfig: "private",
    }),
    { Path: "tools", TMP: "temp" },
  );
});
test("planner requests the missing scope before spending a read and cites current evidence", () => {
  const { clarification, full, partial } = planningDemo();
  assert.deepEqual(clarification.events, ["ask:date"]);
  assert.deepEqual(full.events, [
    "read:visitor-guide",
    "discard:wrong-date",
    "replan:H-24",
    "read:H-24",
    "replan:admissions-desk",
    "read:admissions-desk",
  ]);
  assert.deepEqual(full.known.lastEntry, {
    value: "16:00",
    source: "admissions-desk",
  });
  assert.equal(partial.state, "partial");
  assert.deepEqual(partial.known, {
    opens: { value: "10:00", source: "H-24" },
  });
  assert.deepEqual(partial.missing, ["lastEntry"]);
});
test("planner drops an unofficial lead, exits cycles and respects zero budget", () => {
  const goal = { date: "2030-12-24", wants: ["lastEntry" as const] };
  const weak = planVisit(goal, holidayLeads, ["forum"], 1);
  assert.deepEqual(weak.known, {});
  assert.ok(weak.events.includes("discard:unofficial"));
  const cyclic = planVisit(
    goal,
    [
      {
        id: "A",
        date: goal.date,
        authority: "museum",
        fields: {},
        successor: "A",
      },
    ],
    ["A"],
    9,
  );
  assert.deepEqual(cyclic.events, ["read:A", "stop:no-new-lead"]);
  assert.deepEqual(planVisit(goal, holidayLeads, ["H-24"], 0).events, [
    "stop:budget",
  ]);
  assert.throws(() => planVisit(goal, holidayLeads, [], 1.5), /budget/);
});
test("planner surfaces inconsistent current sources instead of silently overwriting a cited time", () => {
  const date = "2030-12-24";
  const out = planVisit(
    { date, wants: ["opens", "lastEntry"] },
    [
      {
        id: "desk-A",
        date,
        authority: "museum",
        fields: { opens: "09:00" },
        successor: "desk-B",
      },
      {
        id: "desk-B",
        date,
        authority: "museum",
        fields: { opens: "10:00", lastEntry: "16:00" },
      },
    ],
    ["desk-A"],
    2,
  );
  assert.equal(out.state, "partial");
  assert.equal(out.known.opens, undefined);
  assert.deepEqual(out.known.lastEntry, { value: "16:00", source: "desk-B" });
  assert.ok(out.events.includes("stop:conflict:desk-A:desk-B"));
});

test("the order of requested fields never hides a fact from a paid read", () => {
  const {openingFirst, admissionFirst} = planningDemo();
  const expected = {
    state: "partial",
    known: { opens: {value: "10:00", source: "desk-B"} },
    missing: ["lastEntry"],
    events: ["read:desk-A", "read:desk-B", "stop:conflict:desk-A:desk-B"],
    next: "Ask the admissions desk to reconcile desk-A and desk-B.",
  };
  assert.deepEqual(openingFirst, expected);
  assert.deepEqual(admissionFirst, expected);
});

test("a conflict hands off the disputed field even with a third read available", () => {
  const date = "2030-12-24";
  const result = planVisit({date, wants:["lastEntry", "opens"]}, [
    {id:"A", date, authority:"museum", fields:{lastEntry:"16:00"}},
    {id:"B", date, authority:"museum", fields:{lastEntry:"16:30", opens:"10:00"}, successor:"C"},
    {id:"C", date, authority:"museum", fields:{opens:"11:00", lastEntry:"17:00"}},
  ], ["A", "B"], 3);
  assert.deepEqual(result.events, ["read:A", "read:B", "stop:conflict:A:B"]);
  assert.deepEqual(result.known, {opens:{value:"10:00", source:"B"}});
  assert.deepEqual(result.missing, ["lastEntry"]);
});

test("memory survives restart, expires at its boundary, and stays scoped to owner and assignment", (t) => {
  const out = memoryDemo(temporary(t));
  assert.deepEqual(
    out.firstAssignment.map((x) => x.key),
    ["clock", "entrance", "party-size"],
  );
  assert.deepEqual(
    out.nextAssignment.map((x) => x.key),
    ["clock", "party-size"],
  );
  assert.deepEqual(out.otherVisitor, []);
  assert.deepEqual(out.corrected[0], {
    id: out.nextAssignment[0].id,
    key: "clock",
    value: "12-hour",
    source: "visit-2:message-1",
    job: "",
    expires: null,
    revision: 2,
  });
  assert.deepEqual([out.expired, out.finishedNotes, out.deleted], [1, 1, true]);
  assert.deepEqual(out.afterDeletion, []);
});
test("memory rejects implicit persistence, cross-owner correction, stale revision and expired correction", () => {
  const db = new VisitorMemory(":memory:");
  try {
    const note = {
      key: "clock",
      value: "24-hour",
      source: "form:2",
      expires: 8,
    };
    assert.throws(
      () => db.remember("ada", { kind: "preference", consent: false }, note, 1),
      /opt-in/,
    );
    db.remember("ada", { kind: "preference", consent: true }, note, 1);
    const original = db.inspect("ada", "visit", 1)[0];
    assert.throws(
      () => db.correct("ben", "", "clock", original, "12-hour", "form:4", 2),
      /matching/,
    );
    assert.equal(db.forget("ben", "", "clock", original), false);
    db.correct("ada", "", "clock", original, "12-hour", "form:4", 2);
    assert.throws(
      () => db.correct("ada", "", "clock", original, "24-hour", "form:3", 3),
      /matching/,
    );
    assert.deepEqual(db.inspect("ada", "another", 8), []);
    assert.throws(
      () =>
        db.correct(
          "ada",
          "",
          "clock",
          { ...original, revision: 2 },
          "24-hour",
          "form:5",
          8,
        ),
      /matching/,
    );
    assert.equal(db.expire(8), 1);
    db.remember(
      "ada",
      { kind: "preference", consent: true },
      { ...note, expires: 15 },
      9,
    );
    assert.throws(
      () =>
        db.correct("ada", "", "clock", original, "24-hour", "old-retry", 10),
      /matching/,
    );
    assert.equal(db.forget("ada", "", "clock", original), false);
    assert.throws(() => db.finish("ada", ""), /assignment/);
  } finally {
    db.close();
  }
});
test("Git workspace rejects a stale batch before changing either page and preserves an independent edit after undo", (t) => {
  const dir = temporary(t);
  const out = workspaceDemo(dir);
  assert.equal(out.rejected, true);
  assert.deepEqual(out.conflicts, ["access.md"]);
  assert.match(out.staleSite["hours.md"], /pending/);
  assert.match(
    out.published["access.md"],
    /east entrance while the north lift/,
  );
  assert.match(out.afterUndo["access.md"], /north gate while the lift/);
  assert.match(out.afterUndo["welcome.md"], /winter exhibition/);
  assert.match(
    readFileSync(join(dir, "published", "hours.md"), "utf8"),
    /16:00/,
  );
  assert.match(
    readFileSync(join(dir, "after-undo", "hours.md"), "utf8"),
    /pending/,
  );
});
test("workspace detects conflicting undo atomically, rejects cross-owner review and stale same-draft writer", (t) => {
  const ws = SiteWorkspace.create(join(temporary(t), "site.git"));
  ws.begin("editor", "hours");
  const old = ws.review("editor", "hours");
  ws.stage("editor", "hours", "hours.md", "Edited opening.\n", old.draft);
  assert.throws(
    () => ws.stage("editor", "hours", "access.md", "Stale edit", old.draft),
    /pointer changed/,
  );
  ws.stage("editor", "hours", "access.md", "East entrance.\n");
  const ready = ws.review("editor", "hours");
  assert.throws(() => ws.publish("visitor", "hours", ready), /stale/);
  assert.throws(
    () => ws.publish("editor", "hours", { ...ready, changes: [] }),
    /review text changed/,
  );
  const receipt = ws.publish("editor", "hours", ready);
  ws.externalEdit("access.md", "New site policy.\n");
  assert.equal(ws.publish("editor", "hours", ready), receipt);
  assert.throws(
    () => ws.stage("editor", "hours", "access.md", "late"),
    /sealed/,
  );
  assert.throws(() => ws.undo("editor", "hours", receipt), /undo conflicts/);
  assert.equal(ws.live()["hours.md"], "Edited opening.\n");
  assert.equal(ws.live()["access.md"], "New site policy.\n");
});
test("retry of an undo after restart preserves another editor's identical later wording", (t) => {
  const directory = join(temporary(t), "site.git");
  const ws = SiteWorkspace.create(directory);
  ws.begin("editor", "winter");
  ws.stage("editor", "winter", "welcome.md", "Winter walk.\n");
  const published = ws.publish(
    "editor",
    "winter",
    ws.review("editor", "winter"),
  );
  const originalUndo = ws.undo("editor", "winter", published);
  ws.externalEdit("welcome.md", "Winter walk.\n");
  const reopened = new SiteWorkspace(directory);
  assert.equal(reopened.undo("editor", "winter", published), originalUndo);
  assert.equal(reopened.live()["welcome.md"], "Winter walk.\n");
});
test("portable checkpoint reopens changed facts, checks grant and version and refuses a revoked principal", (t) => {
  const out = portableDemo(temporary(t));
  assert.equal(out.firstWorkerExit, 74);
  assert.equal(out.result.result, "H-24: yes at 16:30; last admission 16:45.");
  assert.equal(out.sourceReads, 1);
  const m = new Museum();
  try {
    const file = pauseVisit("visit-8", "visitor", "2030-12-24", "16:30");
    const grant = { owner: "visitor" as const, digest: digestOf(file) };
    assert.throws(
      () => resumeVisit(file, { ...grant, owner: "editor" }, m, runtimeB),
      /not authorized/,
    );
    assert.throws(
      () => resumeVisit(file.replace("16:30", "12:00"), grant, m, runtimeB),
      /not authorized/,
    );
    assert.throws(
      () =>
        resumeVisit(
          file.replace('"schema": 1', '"schema": 0'),
          grant,
          m,
          runtimeB,
        ),
      /unrecognized/,
    );
    m.db.exec("UPDATE principals SET active=0 WHERE actor='visitor'");
    assert.throws(
      () => resumeVisit(file, grant, m, runtimeB),
      /actor_inactive/,
    );
    assert.equal(m.noticeCalls, 0);
  } finally {
    m.close();
  }
});
test("MCP detects an actual exit between lookup and reply then reinitializes a fresh subprocess", async () => {
  const r = await mcpDemo();
  assert.match(r.interruption, /exit 75/);
  assert.equal(r.recovered.id, "H-24");
  assert.equal(r.recovered.lastEntry, "16:00");
  assert.equal(r.firstConnection.at(-1)?.direction, "out");
  assert.equal(r.newConnection.at(-1)?.direction, "in");
});
test("MCP initialization, tool failures and unavailable dates stay distinct", async () => {
  const c = new MuseumConnection();
  try {
    await assert.rejects(c.request("tools/list"), /Initialize/);
    await c.initialize();
    assert.equal((await c.lookup("2031-07-04")).lastEntry, null);
    await assert.rejects(c.lookup("2030-02-30"), /invalid_date/);
    await assert.rejects(
      c.request("tools/call", { name: "absent", arguments: {} }),
      /Unknown tool/,
    );
    const extra = await c.request("tools/call", {
      name: "lookup_notice",
      arguments: { date: "2030-12-24", actor: "other" },
    });
    assert.equal(extra.isError, true);
  } finally {
    await c.close();
  }
});
test("an MCP success still requires a valid dated notice before the harness may use it", () => {
  const date = "2030-12-24";
  const n = {
    id: "H-24",
    date,
    opens: "10:00",
    lastEntry: "16:00",
    closes: "17:00",
  };
  assert.deepEqual(readNoticeResult(JSON.stringify(n), date), n);
  for (const other of [
    { ...n, lastEntry: "18:00" },
    { ...n, date: "2031-07-04" },
    { ...n, extra: "new field" },
    { ...n, opens: "24:00" },
  ]) {
    assert.throws(
      () => readNoticeResult(JSON.stringify(other), date),
      /Invalid notice/,
    );
  }
});
test("MCP booking lookup binds the visitor outside the request and returns the same public reply for absent and foreign records", async () => {
  const ada = await openBookingLookup("ada");
  const ben = await openBookingLookup("ben");
  try {
    assert.deepEqual(await ada.lookup("B-17"), {
      status: "available",
      slots: ["11:00", "14:00"],
    });
    assert.deepEqual(await ben.lookup("B-29"), {
      status: "available",
      slots: ["11:00", "14:00"],
    });
    assert.deepEqual(await ada.lookup("B-29"), await ada.lookup("B-99"));
    assert.deepEqual(await ben.lookup("B-17"), { status: "unavailable" });
  } finally {
    await Promise.all([ada.close(), ben.close()]);
  }
});
