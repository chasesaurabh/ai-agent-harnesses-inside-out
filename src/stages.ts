import { existsSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { SqliteJournal, initial, drive } from "./harness.ts";
import { Museum, MOVE_TO, bookingApp, proposing } from "./museum.ts";

export async function bookingStage(stage: string, directory: string) {
  if (!directory) throw Error("Supply a disposable exercise directory.");
  if (!["prepare", "crash", "inspect", "recover"].includes(stage))
    throw Error("Expected prepare, crash, inspect or recover.");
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
    if (stage === "crash" || stage === "recover") {
      if (stage === "crash") {
        if (j.read(id).state.phase !== "ready" || m.history().length !== 0)
          throw Error("The crash drill requires a fresh prepared run.");
        // This deliberately terminates only this CLI process at a documented boundary.
        m.afterMoveCommit = () => process.exit(75);
      }
      const app = bookingApp(m, "school-staff", approval);
      await drive(
        j,
        id,
        app,
        proposing(
          "move_booking",
          { booking: "school-7", slot: MOVE_TO },
          "Move verified.",
        ),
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
