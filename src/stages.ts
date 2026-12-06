import { existsSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { SqliteJournal, initial, drive, inspectLegacyFailure } from "./harness.ts";
import { Museum, MOVE_TO, bookingApp, proposing } from "./museum.ts";

export async function bookingStage(stage: string, directory: string) {
  if (!directory) throw Error("Supply a disposable exercise directory.");
  if (!["prepare", "hold", "crash", "inspect", "recover", "recover-legacy"].includes(stage))
    throw Error("Expected prepare, hold, crash, inspect, recover or recover-legacy.");
  const root = resolve(directory),
    runs = join(root, "runs.sqlite"),
    service = join(root, "museum.sqlite");
  if (stage === "prepare") {
    if (existsSync(runs) || existsSync(service))
      throw Error(
        "These lab database names already exist; choose a fresh directory.",
      );
    mkdirSync(root, { recursive: true });
  } else if (!existsSync(runs) || !existsSync(service))
    throw Error("Prepare this exercise directory first.");
  const j = new SqliteJournal(runs),
    m = new Museum(service),
    id = "move-7",
    approval = "G-move";
  try {
    if (stage === "prepare") {
      m.grant("school-staff", ["move", "school-7", MOVE_TO], approval);
      j.create(initial(id, "Move the school visit.", 4, 24 * 60 * 60 * 1000));
    }
    if (stage === "hold" || stage === "crash" || stage === "recover" || stage === "recover-legacy") {
      if (stage === "crash" || stage === "hold") {
        if (j.read(id).state.phase !== "ready" || m.history().length !== 0)
          throw Error("This drill requires a fresh prepared run.");
        // This deliberately terminates only this CLI process at a documented boundary.
        if (stage === "crash") m.afterMoveCommit = () => process.exit(75);
      }
      const app = bookingApp(m, "school-staff", approval);
      if (stage === "recover-legacy") {
        const old = j.read(id).state;
        const last = j.events(id).at(-1)?.code;
        if (old.phase === "failed" && last === "unknown_tool") inspectLegacyFailure(j, id, app);
        else if (old.pending?.tool !== "move_booking" ||
          !((old.phase === "pending" && old.pending.effect === undefined) ||
            (old.phase === "failed" && last === "operation_not_committed") ||
            (old.phase === "uncertain" && last === "receipt_history_unverified")))
          throw Error("Expected a legacy interrupted move with an outstanding receipt.");
      }
      if (stage === "recover" && j.read(id).state.phase === "ready" && !j.read(id).state.observations.length)
        throw Error("No dispatched move to recover.");
      await drive(
        j,
        id,
        app,
        proposing(
          "move_booking",
          { booking: "school-7", slot: MOVE_TO },
          "Move verified.",
        ),
        { verifiedLegacyReceiver: stage === "recover-legacy", pauseAfter: stage === "hold" ? "proposed" : undefined },
      );
    }
    return {
      stage,
      checkpoint: j.read(id).state,
      events: j.events(id),
      booking: m.visit(),
      history: m.history(),
    };
  } finally {
    j.close();
    m.close();
  }
}
