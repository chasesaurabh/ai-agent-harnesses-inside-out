import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Museum } from "../src/museum.ts";
import { planVisit, holidayLeads } from "./planning.ts";
import type { Lead } from "./planning.ts";
import { VisitorMemory } from "./memory.ts";
import { SiteWorkspace } from "./workspace.ts";
import { localProcessEnv } from "./process-env.ts";

export function planningDemo() {
  const wants = ["opens", "lastEntry"] as const;
  const goal = { date: "2030-12-24", wants: [...wants] };
  const conflictingNotices: Lead[] = [
    { id: "desk-A", authority: "museum", date: goal.date, fields: { lastEntry: "16:00" } },
    { id: "desk-B", authority: "museum", date: goal.date, fields: { opens: "10:00", lastEntry: "16:30" } },
  ];
  const desks = conflictingNotices.map(notice => notice.id);
  return {
    clarification: planVisit(
      { wants: [...wants] },
      holidayLeads,
      ["visitor-guide"],
      3,
    ),
    full: planVisit(goal, holidayLeads, ["visitor-guide", "forum"], 3),
    partial: planVisit(goal, holidayLeads, ["H-24"], 1),
    openingFirst: planVisit(goal, conflictingNotices, desks, 2),
    admissionFirst: planVisit({ ...goal, wants: ["lastEntry", "opens"] }, conflictingNotices, desks, 2),
  };
}

export function memoryDemo(directory: string) {
  const file = join(directory, "memory.sqlite");
  let notes = new VisitorMemory(file);
  try {
    notes.remember(
      "ada",
      { kind: "assignment", job: "today" },
      { key: "entrance", value: "east", source: "visit-1:message-1" },
      1,
    );
    notes.remember(
      "ada",
      { kind: "preference", consent: true },
      { key: "clock", value: "24-hour", source: "visit-1:message-2" },
      1,
    );
    notes.remember(
      "ada",
      { kind: "preference", consent: true },
      {
        key: "party-size",
        value: "3",
        source: "visit-1:message-3",
        expires: 4,
      },
      1,
    );
    const firstAssignment = notes.inspect("ada", "today", 1);
    notes.close();
    notes = new VisitorMemory(file);
    const nextAssignment = notes.inspect("ada", "tomorrow", 2);
    const otherVisitor = notes.inspect("ben", "today", 2);
    notes.correct(
      "ada",
      "",
      "clock",
      nextAssignment.find((n) => n.key === "clock")!,
      "12-hour",
      "visit-2:message-1",
      2,
    );
    const corrected = notes.inspect("ada", "tomorrow", 2);
    const finishedNotes = notes.finish("ada", "today");
    const atExpiryBeforeCleanup = notes.inspect("ada", "tomorrow", 4);
    notes.remember("ada", { kind: "preference", consent: true }, {
      key: "party-size", value: "4", source: "visit-3:message-1", expires: 5,
    }, 4);
    const renewedPartySize = notes.inspect("ada", "tomorrow", 4).find(n => n.key === "party-size")!;
    const staleDeletion = notes.forget("ada", "", "party-size", corrected.find(n => n.key === "party-size")!);
    const expired = notes.expire(5);
    const deleted = notes.forget(
      "ada",
      "",
      "clock",
      corrected.find((n) => n.key === "clock")!,
    );
    return {
      firstAssignment,
      nextAssignment,
      otherVisitor,
      corrected,
      finishedNotes,
      atExpiryBeforeCleanup,
      renewedPartySize,
      staleDeletion,
      expired,
      deleted,
      afterDeletion: notes.inspect("ada", "tomorrow", 5),
    };
  } finally {
    notes.close();
  }
}

export function workspaceDemo(directory: string) {
  const repo = join(directory, "site.git");
  let ws = SiteWorkspace.create(repo);
  const owner = "editor",
    id = "guide-update";
  const before = ws.live();
  ws.begin(owner, id);
  ws.stage(
    owner,
    id,
    "hours.md",
    before["hours.md"].replace("pending", "16:00"),
  );
  ws.stage(
    owner,
    id,
    "access.md",
    before["access.md"].replace("main gate", "east entrance"),
  );
  const oldReview = ws.review(owner, id);
  ws = new SiteWorkspace(repo); // Reopen the repository with no process-local review state.
  ws.externalEdit(
    "access.md",
    before["access.md"].replace(
      "main gate",
      "north gate while the lift is inspected",
    ),
  );
  let rejected = false;
  try {
    ws.publish(owner, id, oldReview);
  } catch (e) {
    if ((e as Error).message !== "review is stale") throw e;
    rejected = true;
  }
  const staleSite = ws.live();
  const updated = ws.review(owner, id);
  ws.rebase(owner, id, updated, {
    "access.md":
      "Visitor access\nUse the east entrance while the north lift is inspected.\n",
  });
  const approved = ws.review(owner, id);
  const receipt = ws.publish(owner, id, approved);
  const published = ws.live();
  ws.materialize(join(directory, "published"));
  ws.externalEdit("welcome.md", "Welcome to the winter exhibition.\n");
  ws.undo(owner, id, receipt);
  ws.materialize(join(directory, "after-undo"));
  return {
    rejected,
    conflicts: updated.conflicts,
    staleSite,
    reviewedPages: approved.changes.map((c) => c.page),
    published,
    afterUndo: ws.live(),
    snapshots: ["published", "after-undo"],
  };
}

export function portableDemo(directory: string) {
  const database = join(directory, "museum.sqlite");
  const worker = fileURLToPath(
    new URL("./portable-worker.ts", import.meta.url),
  );
  const launch = (stage: string) =>
    spawnSync(process.execPath, [worker, stage, directory], {
      encoding: "utf8",
      windowsHide: true,
      env: localProcessEnv(),
    });
  const first = launch("pause");
  if (first.status !== 74)
    throw new Error(
      "First worker did not exit at the saved checkpoint: " + first.stderr,
    );
  const museum = new Museum(database);
  try {
    museum.db
      .prepare("UPDATE notices SET lastEntry='16:45' WHERE id='H-24'")
      .run();
  } finally {
    museum.close();
  }
  const next = launch("resume");
  if (next.status !== 0)
    throw new Error("Replacement worker failed: " + next.stderr);
  return {
    firstWorkerExit: first.status,
    checkpoint: JSON.parse(
      readFileSync(join(directory, "paused-run.json"), "utf8"),
    ),
    ...JSON.parse(next.stdout),
  };
}
