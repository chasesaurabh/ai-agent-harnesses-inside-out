import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assemble,
  drive,
  initial,
  MemoryJournal,
  parseReply,
  Refusal,
  SqliteJournal,
  supplyInput, pendingQuestion,
} from "./harness.ts";
import type { Model, State, Journal } from "./harness.ts";
import {
  ACCESS_NOTE,
  bookingApp,
  editingApp,
  HOLIDAY,
  HOLIDAY_PAGE,
  invoiceApp,
  lookupNotice,
  MOVE_TO,
  Museum,
  PAGE,
  proposing,
  visitorAnswer,
  visitorApp,
  visitorModel,
} from "./museum.ts";
import {
  migrate,
  operate,
  resumeApproval,
  rollback,
  runWorkers,
} from "./maintenance.ts";
import type { V1 } from "./maintenance.ts";

function short(s: State, j: Journal) {
  return {
    phase: s.phase,
    turns: s.turn,
    message: s.message,
    events: j.events(s.runId).map((e) => e.code),
  };
}
function newRun(id: string, question: string, max = 4) {
  const journal = new MemoryJournal();
  journal.create(initial(id, question, max));
  return journal;
}
export async function opening(m: Museum) {
  const question = "Can I get in at 16:30 on " + HOLIDAY + "?";
  const state = initial("visitor", question);
  const app = visitorApp(m),
    journal = new MemoryJournal();
  journal.create(state);
  const proposal = parseReply(
    await visitorModel(assemble(state, app), new AbortController().signal),
  );
  const callsAfterProposal = m.noticeCalls;
  const run = await drive(journal, state.runId, app, visitorModel);
  const direct = lookupNotice(m, "visitor", HOLIDAY);
  return {
    proposal,
    callsAfterProposal,
    ...short(run, journal),
    direct: visitorAnswer({ ...direct }),
    source: direct.id,
  };
}

export async function loop(m: Museum) {
  const app = visitorApp(m);
  async function run(id: string, question: string, model: Model, max = 4) {
    const j = newRun(id, question, max);
    return short(await drive(j, id, app, model), j);
  }
  const j = newRun("ambiguous", "Can I get in at 4:30 pm on the holiday?");
  const waiting = await drive(j, "ambiguous", app, visitorModel);
  const prompt = pendingQuestion(waiting);
  supplyInput(j, "ambiguous", prompt.id, HOLIDAY);
  const resumed = await drive(j, "ambiguous", app, visitorModel);
  return {
    firstQuestion: waiting.message,
    resumed: short(resumed, j),
    malformed: await run("malformed", HOLIDAY, () => ({
      kind: "text",
      content: "hello",
    })),
    overBudget: await run(
      "repeat",
      HOLIDAY,
      () => ({ kind: "act", tool: "lookup_notice", args: { date: HOLIDAY } }),
      2,
    ),
    unsupported: await run("confident", HOLIDAY, () => ({
      kind: "finish",
      answer: "Yes.",
    })),
  };
}

export async function restart() {
  const dir = mkdtempSync(join(tmpdir(), "museum-run-"));
  const file = join(dir, "runs.sqlite"),
    db = join(dir, "museum.sqlite");
  const m = new Museum(db);
  let journal = new SqliteJournal(file);
  try {
    const app = visitorApp(m);
    journal.create(initial("restart", HOLIDAY));
    await drive(journal, "restart", app, visitorModel, {
      pauseAfter: "observed",
    });
    const before = assemble(journal.read("restart").state, app);
    journal.close();
    journal = new SqliteJournal(file);
    const after = assemble(journal.read("restart").state, app);
    const same = JSON.stringify(before) === JSON.stringify(after);
    const run = await drive(journal, "restart", app, visitorModel);
    return {
      sameRequestAfterReopen: same,
      nextRequest: after,
      ...short(run, journal),
    };
  } finally {
    journal.close();
    m.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function contracts(m: Museum) {
  const app = visitorApp(m);
  async function exercise(id: string, model: Model) {
    const j = newRun(id, HOLIDAY);
    return short(await drive(j, id, app, model), j);
  }
  const malformed = await exercise(
    "date",
    proposing("lookup_notice", { date: "2030-02-30" }, "unused"),
  );
  const extra = await exercise(
    "shape",
    proposing("lookup_notice", { date: HOLIDAY, role: "staff" }, "unused"),
  );
  const absent = await exercise(
    "tool",
    proposing("publish_page", {}, "unused"),
  );
  const badResult = () => {
    m.db.prepare("UPDATE notices SET closes='later' WHERE id='H-24'").run();
  };
  const grant = "move-contract";
  m.grant("school-staff", ["move", "school-7", MOVE_TO], grant);
  const deniedJournal = newRun("scope", "Move booking.");
  const denied = short(
    await drive(
      deniedJournal,
      "scope",
      bookingApp(m, "visitor", grant),
      proposing(
        "move_booking",
        { booking: "school-7", slot: MOVE_TO },
        "Move verified.",
      ),
    ),
    deniedJournal,
  );
  badResult();
  const invalidResult = await exercise("bad-result", visitorModel);
  return {
    malformed,
    extra,
    absent,
    denied,
    invalidResult,
    history: m.history().length,
  };
}

export async function booking(
  contract: "status" | "deduplicate" | "neither" = "status",
) {
  const dir = mkdtempSync(join(tmpdir(), "museum-booking-"));
  const jf = join(dir, "runs.sqlite"),
    mf = join(dir, "museum.sqlite");
  let m = new Museum(mf),
    j = new SqliteJournal(jf);
  const model = proposing(
    "move_booking",
    { booking: "school-7", slot: MOVE_TO },
    "Move verified.",
  );
  try {
    const grant = "G-move";
    m.grant("school-staff", ["move", "school-7", MOVE_TO], grant);
    j.create(initial("move-7", "Move the school visit."));
    m.dropNextMoveReply = true;
    const lost = await drive(
      j,
      "move-7",
      bookingApp(m, "school-staff", grant, contract),
      model,
    );
    const persistedAfterLoss = {
      phase: lost.phase,
      visit: m.visit()?.slot,
      operationCount: m.history().length,
    };
    j.close();
    m.close();
    j = new SqliteJournal(jf);
    m = new Museum(mf);
    const run = await drive(
      j,
      "move-7",
      bookingApp(m, "school-staff", grant, contract),
      model,
    );
    return {
      contract,
      persistedAfterLoss,
      ...short(run, j),
      history: m.history(),
      actualVisit: m.visit()?.slot,
    };
  } finally {
    j.close();
    m.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function editing(m: Museum) {
  const first = { page: "hours", base: "1", body: HOLIDAY_PAGE };
  m.grant("editor", ["draft", "hours", "1", first.body], "A1");
  // Independent author changes the live page before our approved draft is saved.
  m.db
    .prepare(
      "UPDATE pages SET revision=revision+1, body=? WHERE id='hours' AND revision=1",
    )
    .run(PAGE + " " + ACCESS_NOTE);
  async function save(id: string, proposal: typeof first, grant: string) {
    const j = newRun(id, "Prepare holiday hours.");
    return short(
      await drive(
        j,
        id,
        editingApp(m, "editor", grant),
        proposing("save_draft", proposal, "Draft verified."),
      ),
      j,
    );
  }
  const conflict = await save("stale", first, "A1");
  const rebased = {
    ...first,
    base: "2",
    body: HOLIDAY_PAGE + " " + ACCESS_NOTE,
  };
  const denied = await save("unapproved", rebased, "A1");
  m.grant("editor", ["draft", "hours", "2", rebased.body], "A2");
  const saved = await save("rebased", rebased, "A2");
  return { conflict, denied, saved, drafts: m.drafts(), live: m.page() };
}

export function upgrade(m: Museum) {
  const v1: V1 = {
    format: 1,
    run: "paused-4",
    visit: "school-7",
    time: MOVE_TO,
    approval: "G-old",
  };
  m.grant("school-staff", ["move", v1.visit, v1.time], v1.approval);
  const v2 = migrate(v1);
  const pinned = resumeApproval(m, v1),
    converted = resumeApproval(m, v2);
  const restored = rollback(v2);
  const rolledBack = resumeApproval(m, restored);
  m.db.prepare("UPDATE approvals SET active=0 WHERE id=?").run(v1.approval);
  let afterRevocation = "unexpected success";
  try {
    resumeApproval(m, v2);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    afterRevocation = e.message;
  }
  return {
    v1,
    v2,
    pinned,
    converted,
    rolledBack,
    sameAfterRollback: JSON.stringify(v1) === JSON.stringify(restored),
    afterRevocation,
    history: m.history().length,
  };
}

// Faulty inherited reader treats the fixture's historical limit as a universal contract.
export async function takeover(m: Museum) {
  async function triage(id: string, candidate: "inherited" | "repaired") {
    const j = newRun(candidate + "-" + id, "Triage invoice " + id);
    const model: Model = (r) => {
      const o = r.observations.at(-1);
      if (!o) return { kind: "act", tool: "read_invoice", args: { id } };
      const limit =
        candidate === "inherited" ? 10000 : Number(o.value.limitCents);
      return {
        kind: "finish",
        answer:
          Number(o.value.amountCents) > limit
            ? "manual review"
            : "within policy",
      };
    };
    const s = await drive(
      j,
      candidate + "-" + id,
      invoiceApp(m, "reviewer"),
      model,
    );
    return short(s, j);
  }
  const baseline = await triage("INV-7", "inherited");
  // The approval threshold changes while a maintainer is validating yesterday's policy.
  m.db
    .prepare("UPDATE invoices SET limitCents=? WHERE id=?")
    .run(9000, "INV-8");
  const inherited = await triage("INV-8", "inherited");
  const repaired = await triage("INV-8", "repaired");
  const denied = await triage("INV-9", "repaired");
  return {
    baseline,
    inherited,
    repaired,
    denied,
    oldLimitCents: 10000,
    currentLimitCents: 9000,
  };
}

export async function runLab(name: string) {
  if (name === "restart") return restart();
  if (name === "booking")
    return {
      status: await booking("status"),
      deduplicate: await booking("deduplicate"),
      neither: await booking("neither"),
    };
  const m = new Museum();
  try {
    switch (name) {
      case "opening":
        return await opening(m);
      case "loop":
        return await loop(m);
      case "contracts":
        return await contracts(m);
      case "editing":
        return await editing(m);
      case "workers":
        return await runWorkers(m);
      case "upgrade":
        return upgrade(m);
      case "operate":
        return operate();
      case "takeover":
        return await takeover(m);
      default:
        throw Error(
          "Unknown lab. Choose opening, loop, restart, contracts, booking, editing, workers, upgrade, operate, or takeover.",
        );
    }
  } finally {
    m.close();
  }
}
