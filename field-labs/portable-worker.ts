import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Museum } from "../src/museum.ts";
import { digestOf, pauseVisit, resumeVisit, runtimeB } from "./portable.ts";

const [operation, directory] = process.argv.slice(2);
if (!directory || !["pause", "resume"].includes(operation))
  throw new Error("Expected pause|resume and a lab directory");
const museum = new Museum(join(directory, "museum.sqlite"));
const path = join(directory, "paused-run.json");
try {
  if (operation === "pause") {
    const record = pauseVisit("visit-4", "visitor", "2030-12-24", "16:30");
    writeFileSync(path, record, { flag: "wx" });
    museum.db.exec(
      "CREATE TABLE exports(run TEXT PRIMARY KEY, owner TEXT NOT NULL, digest TEXT NOT NULL)",
    );
    museum.db
      .prepare("INSERT INTO exports VALUES(?,?,?)")
      .run("visit-4", "visitor", digestOf(record));
    // The durable service and checkpoint survive this worker. No acknowledgement is sent.
    process.exitCode = 74;
  } else {
    const authorization = museum.db
      .prepare("SELECT owner,digest FROM exports WHERE run=?")
      .get("visit-4");
    if (
      authorization?.owner !== "visitor" ||
      typeof authorization.digest !== "string"
    )
      throw new Error("No trusted export");
    const grant = { owner: "visitor" as const, digest: authorization.digest };
    const result = resumeVisit(
      readFileSync(path, "utf8"),
      grant,
      museum,
      runtimeB,
    );
    console.log(JSON.stringify({ result, sourceReads: museum.noticeCalls }));
  }
} finally {
  museum.close();
}
