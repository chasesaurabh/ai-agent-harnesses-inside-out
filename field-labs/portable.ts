import { createHash } from "node:crypto";
import { Museum, lookupNotice, visitorAnswer } from "../src/museum.ts";
import type { Actor, Notice } from "../src/museum.ts";

type Pause = {
  schema: 1;
  run: string;
  owner: Actor;
  date: string;
  arrival: string;
  next: "read-current-notice";
};
export interface ReaderRuntime {
  name: string;
  render(notice: Notice, arrival: string): string;
}
export const runtimeB: ReaderRuntime = {
  name: "replacement-worker",
  render: (notice, arrival) => visitorAnswer({ ...notice }, arrival),
};
export function pauseVisit(
  run: string,
  owner: Actor,
  date: string,
  arrival: string,
): string {
  const checkpoint: Pause = {
    schema: 1,
    run,
    owner,
    date,
    arrival,
    next: "read-current-notice",
  };
  const exported = JSON.stringify(checkpoint, null, 2);
  decode(exported);
  return exported;
}

function decode(exported: string): Pause {
  const row = JSON.parse(exported) as Record<string, unknown> | null;
  if (
    !row ||
    typeof row !== "object" ||
    Object.keys(row).sort().join(",") !==
      "arrival,date,next,owner,run,schema" ||
    row.schema !== 1 ||
    row.next !== "read-current-notice" ||
    typeof row.run !== "string" ||
    !/^[a-z0-9-]{1,64}$/.test(row.run) ||
    typeof row.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
    typeof row.arrival !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(row.arrival) ||
    !["visitor", "editor", "reviewer", "school-staff"].includes(
      String(row.owner),
    )
  ) {
    throw new Error("unrecognized portable checkpoint");
  }
  return row as Pause;
}

// The caller supplies the trusted checkpoint digest and principal from its own registry.
// A checksum travelling beside an untrusted file cannot establish its authority.
export function resumeVisit(
  exported: string,
  grant: { owner: Actor; digest: string },
  museum: Museum,
  runtime: ReaderRuntime,
) {
  const row = decode(exported);
  if (row.owner !== grant.owner || digestOf(exported) !== grant.digest)
    throw new Error("checkpoint not authorized");
  const notice = lookupNotice(museum, grant.owner, row.date);
  return {
    run: row.run,
    worker: runtime.name,
    source: notice.id,
    result: runtime.render(notice, row.arrival),
  };
}
export function digestOf(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
