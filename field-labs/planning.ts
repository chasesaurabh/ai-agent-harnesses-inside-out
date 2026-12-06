export type VisitGoal = { date?: string; wants: ("opens" | "lastEntry")[] };
type Field = VisitGoal["wants"][number];
type Finding = { value: string; source: string };
export type Lead = {
  id: string;
  authority: "unofficial" | "museum";
  date: string;
  fields: Partial<Record<Field, string>>;
  successor?: string;
};
export type PlanResult = {
  state: "clarify" | "complete" | "partial";
  events: string[];
  known: Partial<Record<Field, Finding>>;
  missing: Field[];
  next: string;
};

export const holidayLeads: Lead[] = [
  {
    id: "visitor-guide",
    authority: "museum",
    date: "2029-12-24",
    fields: { opens: "09:00", lastEntry: "17:30" },
    successor: "H-24",
  },
  {
    id: "forum",
    authority: "unofficial",
    date: "2030-12-24",
    fields: { opens: "08:30", lastEntry: "18:00" },
  },
  {
    id: "H-24",
    authority: "museum",
    date: "2030-12-24",
    fields: { opens: "10:00" },
    successor: "admissions-desk",
  },
  {
    id: "admissions-desk",
    authority: "museum",
    date: "2030-12-24",
    fields: { lastEntry: "16:00" },
  },
];

// The input source IDs are leads. Values only become evidence after a budgeted read.
export function planVisit(
  goal: VisitGoal,
  leads: Lead[],
  startingIds: string[],
  reads: number,
): PlanResult {
  if (!Number.isSafeInteger(reads) || reads < 0)
    throw new Error("invalid read budget");
  const wanted = [...new Set(goal.wants)];
  if (!wanted.length)
    throw new Error("at least one observable outcome is required");
  const known: PlanResult["known"] = {};
  const events: string[] = [];
  if (!goal.date) {
    return {
      state: "clarify",
      events: ["ask:date"],
      known,
      missing: wanted,
      next: "Which date are you visiting?",
    };
  }
  const sources = new Map(leads.map((lead) => [lead.id, lead]));
  if (sources.size !== leads.length) throw new Error("duplicate source ID");
  const queue = [...startingIds];
  const visited = new Set<string>();
  let remaining = reads;
  while (queue.length && remaining) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    remaining--;
    const lead = sources.get(id);
    events.push("read:" + id);
    if (!lead) {
      events.push("missing:" + id);
      continue;
    }
    if (lead.authority !== "museum") {
      events.push("discard:unofficial");
      continue;
    }
    if (lead.date !== goal.date) {
      events.push("discard:wrong-date");
    } else {
      const conflictingSources = new Set<string>();
      for (const field of wanted) {
        const value = lead.fields[field];
        if (!value) continue;
        const previous = known[field];
        if (previous && value !== previous.value) {
          conflictingSources.add(previous.source);
          delete known[field];
        } else {
          known[field] = { value, source: id };
        }
      }
      // Each read pays for the whole notice. Keep its supported fields before
      // handing any disagreements back to the desk.
      if (conflictingSources.size) {
        const previous = [...conflictingSources].sort();
        for (const source of previous) events.push("stop:conflict:" + source + ":" + id);
        return {
          state: "partial", events, known,
          missing: wanted.filter(field => !known[field]),
          next: "Ask the admissions desk to reconcile " + [...previous, id].join(" and ") + ".",
        };
      }
      if (wanted.every((field) => known[field])) {
        return {
          state: "complete",
          events,
          known,
          missing: [],
          next: "Return the cited times.",
        };
      }
    }
    if (lead.successor && !visited.has(lead.successor)) {
      queue.unshift(lead.successor);
      events.push("replan:" + lead.successor);
    }
  }
  const missing = wanted.filter((field) => !known[field]);
  events.push(remaining === 0 ? "stop:budget" : "stop:no-new-lead");
  const labels = {
    opens: "the opening time",
    lastEntry: "the last admission time",
  };
  return {
    state: "partial",
    events,
    known,
    missing,
    next:
      "Ask the admissions desk for " +
      missing.map((f) => labels[f]).join(" and ") +
      ".",
  };
}
