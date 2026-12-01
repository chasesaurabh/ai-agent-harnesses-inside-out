import { setTimeout as delay } from "node:timers/promises";
import { Refusal } from "./harness.ts";
import { HOLIDAY, UNSPECIFIED, isoVisit, lookupNotice } from "./museum.ts";
import type { Museum, Notice } from "./museum.ts";

export type V1 = {
  format: 1;
  run: string;
  visit: string;
  time: string;
  approval: string;
};
export type V2 = {
  format: 2;
  runId: string;
  operation: { booking: string; slot: string };
  approvalRef: string;
  schema: "move/2";
};
export type Saved = V1 | V2;

function exactObject(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === [...keys].sort().join("|")
  );
}
function textField(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function validTime(value: unknown): value is string {
  if (!textField(value)) return false;
  try {
    isoVisit(value);
    return true;
  } catch {
    return false;
  }
}
function isV2(value: unknown): value is V2 {
  return (
    exactObject(value, [
      "format",
      "runId",
      "operation",
      "approvalRef",
      "schema",
    ]) &&
    value.format === 2 &&
    value.schema === "move/2" &&
    textField(value.runId) &&
    textField(value.approvalRef) &&
    exactObject(value.operation, ["booking", "slot"]) &&
    textField(value.operation.booking) &&
    validTime(value.operation.slot)
  );
}
export function migrate(saved: unknown): V2 {
  if (isV2(saved)) return structuredClone(saved);
  if (
    !exactObject(saved, ["format", "run", "visit", "time", "approval"]) ||
    saved.format !== 1 ||
    !textField(saved.run) ||
    !textField(saved.visit) ||
    !validTime(saved.time) ||
    !textField(saved.approval)
  )
    throw new Refusal("migration_invalid");
  return {
    format: 2,
    runId: saved.run,
    operation: { booking: saved.visit, slot: saved.time },
    approvalRef: saved.approval,
    schema: "move/2",
  };
}
export function rollback(saved: unknown): V1 {
  if (!isV2(saved)) throw new Refusal("cannot_downgrade");
  return {
    format: 1,
    run: saved.runId,
    visit: saved.operation.booking,
    time: saved.operation.slot,
    approval: saved.approvalRef,
  };
}
export function resumeApproval(m: Museum, saved: Saved) {
  const s = migrate(saved);
  m.checkGrant(
    "school-staff",
    ["move", s.operation.booking, s.operation.slot],
    s.approvalRef,
  );
  return s.operation;
}

export async function lookupWorkers(
  m: Museum,
  dates: string[],
  concurrency: number,
  signal: AbortSignal,
  simulatedDelayMs = 8,
  deadlineMs = 1_000,
) {
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 4 ||
    dates.length > 12 ||
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1
  )
    throw new Refusal("worker_limit");
  const started = performance.now(),
    slots: Notice[] = new Array(dates.length);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Refusal("worker_deadline")),
    deadlineMs,
  );
  const aborted = () => controller.abort(signal.reason);
  signal.addEventListener("abort", aborted, { once: true });
  if (signal.aborted) aborted();
  let next = 0,
    active = 0,
    peak = 0;
  async function worker() {
    while (next < dates.length) {
      controller.signal.throwIfAborted();
      const index = next++;
      active++;
      peak = Math.max(peak, active);
      try {
        // Each task only receives one date and a read-only service operation.
        await delay(simulatedDelayMs, undefined, { signal: controller.signal });
        slots[index] = lookupNotice(m, "visitor", dates[index]);
      } catch (e) {
        controller.abort();
        throw e;
      } finally {
        active--;
      }
    }
  }
  try {
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(dates.length, concurrency) }, worker),
    );
    const failure = results.find((r) => r.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    return {
      items: slots.map((s) => s.id),
      peak,
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", aborted);
  }
}

export async function runWorkers(m: Museum) {
  const dates = [HOLIDAY, UNSPECIFIED];
  const serial = await lookupWorkers(m, dates, 1, new AbortController().signal);
  const parallel = await lookupWorkers(
    m,
    dates,
    2,
    new AbortController().signal,
  );
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 2);
  let cancellation = "completed";
  try {
    await lookupWorkers(m, dates, 2, abort.signal, 12);
  } catch (e) {
    if (!(e instanceof Error) || e.name !== "AbortError") throw e;
    cancellation = "cancelled";
  } finally {
    clearTimeout(timer);
  }
  const resultsAgree = serial.items.join() === parallel.items.join();
  // Fan in first. Only this coordinator has a draft grant.
  let draftSaved = false;
  if (resultsAgree) {
    const { editingApp, proposing, PAGE } = await import("./museum.ts");
    const { MemoryJournal, initial, drive } = await import("./harness.ts");
    const grant = "worker-draft",
      body = PAGE + " Notices checked: " + parallel.items.join(", ") + ".";
    m.grant("editor", ["draft", "hours", "1", body], grant);
    const log = new MemoryJournal();
    log.create(initial("coordinator", "Save a draft."));
    const run = await drive(
      log,
      "coordinator",
      editingApp(m, "editor", grant),
      proposing(
        "save_draft",
        { page: "hours", base: "1", body },
        "Draft verified.",
      ),
    );
    draftSaved = run.phase === "finished";
  }
  return {
    serial,
    parallel,
    cancellation,
    resultsAgree,
    draftSaved,
    liveRevision: m.page().revision,
    delaySource: "simulated local I/O",
  };
}

export interface Queued {
  id: string;
  readyAt: number;
  attempt: number;
  inputTokens: number;
  write: boolean;
}
export class LocalQueue {
  work: Queued[] = [];
  active = new Map<string, Queued>();
  settled: { id: string; reason: string }[] = [];
  pausedWrites = false;
  concurrency: number;
  constructor(concurrency: number) {
    if (!Number.isInteger(concurrency) || concurrency < 1)
      throw Error("invalid concurrency");
    this.concurrency = concurrency;
  }
  push(job: Queued) {
    if (
      this.work.some((j) => j.id === job.id) ||
      this.active.has(job.id) ||
      this.settled.some((j) => j.id === job.id)
    )
      throw Error("job exists");
    this.work.push({ ...job });
  }
  take(now: number) {
    if (this.active.size >= this.concurrency) return undefined;
    const i = this.work.findIndex(
      (j) => j.readyAt <= now && !(j.write && this.pausedWrites),
    );
    if (i < 0) return undefined;
    const [j] = this.work.splice(i, 1);
    this.active.set(j.id, j);
    return j;
  }
  release(
    id: string,
    now: number,
    outcome: "complete" | "throttled" | "cancelled",
  ) {
    const j = this.active.get(id);
    if (!j) throw Error("job not running");
    this.active.delete(id);
    if (outcome === "throttled" && j.attempt < 2) {
      this.work.push({
        ...j,
        attempt: j.attempt + 1,
        readyAt: now + 50 * 2 ** j.attempt,
      });
      return;
    }
    this.settled.push({ id, reason: outcome });
  }
  inspect(now: number) {
    const ages = this.work.map((j) => Math.max(0, now - j.readyAt));
    return {
      ready: this.work.filter((j) => j.readyAt <= now).length,
      maxReadyAgeMs: Math.max(0, ...ages),
      active: this.active.size,
      pausedWrites: this.pausedWrites,
    };
  }
}
export function operate() {
  const queue = new LocalQueue(1);
  queue.push({
    id: "read",
    readyAt: 0,
    attempt: 0,
    inputTokens: 350,
    write: false,
  });
  queue.push({
    id: "move",
    readyAt: 0,
    attempt: 0,
    inputTokens: 2200,
    write: true,
  });
  const baselineTokens = 350,
    canaryTokens = 2200,
    thresholdRatio = 2;
  queue.pausedWrites = canaryTokens / baselineTokens > thresholdRatio;
  const initial = queue.inspect(600);
  const first = queue.take(600)!;
  const limited = queue.take(600) === undefined;
  queue.release(first.id, 600, "throttled");
  const beforeBackoff = queue.take(649) === undefined;
  const retry = queue.take(650)!;
  queue.release(retry.id, 650, "complete");
  const paused = queue.inspect(700);
  // Simulated operator reconciles the held job before restoring the old request builder.
  const held = queue.work.map((j) => j.id);
  queue.pausedWrites = false;
  const outstanding = queue.take(701)!;
  queue.release(outstanding.id, 701, "cancelled");
  return {
    simulation: "deterministic virtual milliseconds and input-token fixture",
    baselineTokens,
    canaryTokens,
    thresholdRatio,
    initial,
    limited,
    beforeBackoff,
    retriedAt: retry.readyAt,
    paused,
    held,
    settled: queue.settled,
  };
}
