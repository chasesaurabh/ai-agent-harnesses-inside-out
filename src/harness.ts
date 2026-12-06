import { DatabaseSync } from "node:sqlite";

export type Fields = Record<string, unknown>;
export type Reply =
  | { kind: "act"; tool: string; args: Fields }
  | { kind: "wait"; question: string }
  | { kind: "finish"; answer: string };

export type Observation = { tool: string; operation: string; value: Fields };
export type Message = { role: "user" | "assistant"; content: string };
export type Phase =
  | "ready"
  | "model_pending"
  | "pending"
  | "waiting"
  | "finished"
  | "failed"
  | "uncertain";
export interface State {
  version: 2;
  runId: string;
  question: string;
  // Populated on clarification. Older checkpoints may have only the user text.
  messages?: (Message & { inReplyTo?: string })[];
  phase: Phase;
  turn: number;
  maxTurns: number;
  deadline: number;
  observations: Observation[];
  pending?: {
    tool: string; args: Fields; operation: string; effect?: Tool["effect"]; recoveryKey?: string;
    dispatchWithheld?: true;
  };
  message?: string;
}
export interface Tool {
  name: string;
  definition: Fields;
  effect: "read" | "write";
  // Trusted application identity for a write receiver and effect contract.
  recoveryKey?: string;
  execute(args: Fields, operation: string, question?: string): Fields;
  // For a write, a restart uses its application-specific reconciliation contract.
  recover?(args: Fields, operation: string): Fields;
  // The receiver may replay a retained result but cannot create a missing operation.
  recoveryRequiresExisting?: true;
  inspect?(args: Fields, operation: string): Fields;
}
export interface Request {
  question: string;
  messages: Message[];
  turn: number;
  tools: Fields[];
  observations: Observation[];
}
export type Model = (
  request: Request,
  signal: AbortSignal,
) => Promise<unknown> | unknown;
export interface Application {
  tools: Tool[];
  complete(answer: string, observations: Observation[], question: string): boolean;
}
export interface Event {
  runId: string;
  turn: number;
  phase: Phase;
  code: string;
  operation?: string;
  tool?: string;
}

export function initial(
  runId: string,
  question: string,
  maxTurns = 4,
  budgetMs = 10_000,
): State {
  if (
    !runId ||
    !Number.isSafeInteger(maxTurns) ||
    maxTurns < 1 ||
    !Number.isSafeInteger(budgetMs) ||
    budgetMs < 1
  ) {
    throw Error("invalid run limits");
  }
  return {
    version: 2,
    runId,
    question,
    phase: "ready",
    turn: 0,
    maxTurns,
    deadline: Date.now() + budgetMs,
    observations: [],
  };
}

export interface Journal {
  create(state: State): void;
  read(id: string): { state: State; revision: number };
  commit(id: string, revision: number, state: State, event: Event): void;
  events(id: string): Event[];
}

class CheckpointChanged extends Error {
  constructor() { super("checkpoint changed"); }
}

export class MemoryJournal implements Journal {
  private rows = new Map<
    string,
    { state: State; revision: number; history: Event[] }
  >();
  create(state: State) {
    if (this.rows.has(state.runId)) throw Error("run already exists");
    this.rows.set(state.runId, {
      state: structuredClone(state),
      revision: 0,
      history: [],
    });
  }
  read(id: string) {
    const row = this.rows.get(id);
    if (!row) throw Error("unknown run");
    return { state: structuredClone(row.state), revision: row.revision };
  }
  commit(id: string, revision: number, state: State, event: Event) {
    const row = this.rows.get(id);
    if (!row || row.revision !== revision) throw new CheckpointChanged();
    row.state = structuredClone(state);
    row.revision++;
    row.history.push(structuredClone(event));
  }
  events(id: string) {
    return structuredClone(this.rows.get(id)?.history ?? []);
  }
}

export class SqliteJournal implements Journal {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id TEXT, revision INTEGER, event TEXT NOT NULL, PRIMARY KEY (id,revision));
    `);
  }
  create(state: State) {
    this.db
      .prepare("INSERT INTO runs VALUES (?,0,?)")
      .run(state.runId, JSON.stringify(state));
  }
  read(id: string) {
    const row = this.db
      .prepare("SELECT revision,state FROM runs WHERE id=?")
      .get(id);
    if (!row) throw Error("unknown run");
    const state = JSON.parse(String(row.state)) as State;
    if (state.version !== 2) throw Error("unsupported checkpoint version");
    return { state, revision: Number(row.revision) };
  }
  commit(id: string, revision: number, state: State, event: Event) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          "UPDATE runs SET state=?, revision=revision+1 WHERE id=? AND revision=?",
        )
        .run(JSON.stringify(state), id, revision);
      if (result.changes !== 1) throw new CheckpointChanged();
      this.db
        .prepare("INSERT INTO events VALUES (?,?,?)")
        .run(id, revision + 1, JSON.stringify(event));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  events(id: string): Event[] {
    return this.db
      .prepare("SELECT event FROM events WHERE id=? ORDER BY revision")
      .all(id)
      .map((row) => JSON.parse(String(row.event)) as Event);
  }
  close() {
    this.db.close();
  }
}

export class Refusal extends Error {}
export class LostReply extends Error {}

export function parseReply(input: unknown): Reply {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Refusal("invalid_model_reply");
  const r = input as Fields;
  if (
    r.kind === "act" &&
    typeof r.tool === "string" &&
    r.args &&
    typeof r.args === "object" &&
    !Array.isArray(r.args)
  ) {
    return { kind: r.kind, tool: r.tool, args: r.args as Fields };
  }
  if (r.kind === "wait" && typeof r.question === "string" && r.question.trim())
    return { kind: r.kind, question: r.question };
  if (r.kind === "finish" && typeof r.answer === "string" && r.answer.trim())
    return { kind: r.kind, answer: r.answer };
  throw new Refusal("invalid_model_reply");
}

export function assemble(state: State, app: Application): Request {
  return {
    question: state.question,
    messages: state.messages?.map(({ role, content }) => ({ role, content }))
      ?? [{ role: "user", content: state.question }],
    turn: state.phase === "model_pending" ? state.turn : state.turn + 1,
    tools: app.tools.map((t) => t.definition),
    observations: structuredClone(state.observations),
  };
}

async function modelUntil(
  model: Model,
  request: Request,
  deadline: number,
): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        controller.abort();
        reject(new Refusal("deadline"));
      },
      Math.max(1, deadline - Date.now()),
    );
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (Date.now() >= deadline) throw new Refusal("deadline");
        return model(request, controller.signal);
      }),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function remainingModelBudget(state: State): boolean {
  return state.turn < state.maxTurns && Date.now() < state.deadline;
}

// Executes the next transitions until a boundary or, for a crash drill, a named checkpoint.
export async function drive(
  journal: Journal,
  id: string,
  app: Application,
  model: Model,
  options: {
    pauseAfter?: "proposed" | "observed";
    // Older proposals predate receiver binding. The caller must identify the
    // original tool before a read or read-only receipt inspection is safe.
    verifiedLegacyReceiver?: boolean;
  } = {},
): Promise<State> {
  let newProposal: { operation: string; revision: number } | undefined;
  for (;;) {
    const checkpoint = journal.read(id);
    const state = checkpoint.state;
    let revision = checkpoint.revision;
    const executingNew = state.phase === "pending" && newProposal !== undefined &&
      state.pending?.operation === newProposal.operation && revision === newProposal.revision;
    const save = (phase: Phase, code: string, msg?: string) => {
      state.phase = phase;
      state.message = msg;
      const event: Event = { runId: id, turn: state.turn, phase, code };
      if (state.pending)
        Object.assign(event, {
          tool: state.pending.tool,
          operation: state.pending.operation,
        });
      if (phase === "ready") delete state.pending;
      journal.commit(id, revision, state, event);
      revision++;
    };
    // Older drivers treated a missing receipt as a conclusive negative. The
    // correction below admits only inspection, even if an old grant is live.
    if (state.phase === "failed" && state.pending && journal.events(id).at(-1)?.code === "operation_not_committed")
      save("uncertain", "receipt_history_unverified", "receipt_history_unverified");
    const inspectGap = state.phase === "uncertain" && state.message === "receipt_history_unverified";
    if (inspectGap && !state.pending) return state;
    if (state.phase !== "ready" && state.phase !== "pending" && !inspectGap) return state;
    if ((state.phase === "pending" || inspectGap) && state.pending) {
      const { tool: name, args, operation } = state.pending;
      if (state.pending.dispatchWithheld) {
        save("failed", "operation_not_dispatched");
        return state;
      }
      const tool = app.tools.find((t) => t.name === name);
      const unbound = state.pending.effect === undefined;
      if (!tool || (state.pending.effect && state.pending.effect !== tool.effect)
        || (state.pending.recoveryKey && state.pending.recoveryKey !== tool.recoveryKey)
        || (unbound && (!options.verifiedLegacyReceiver || (tool.effect === "write" && !tool.inspect)))) {
        // A pending operation may already have reached its receiver. Preserve
        // its key until the original application can reconcile it.
        if (!inspectGap && state.message !== "reconciliation_tool_unavailable")
          save("pending", "reconciliation_tool_unavailable", "reconciliation_tool_unavailable");
        return state;
      }
      const receiptOnly = tool.inspect ?? (state.pending.recoveryKey && tool.recoveryRequiresExisting ? tool.recover : undefined);
      if (inspectGap && (tool.effect !== "write" || !receiptOnly)) return state;
      // An expired write may already have landed. Do not send another write here.
      const expired = Date.now() >= state.deadline;
      if (expired && (executingNew || tool.effect === "read")) {
        save("failed", "deadline");
        return state;
      }
      try {
        let value: Fields;
        if (tool.effect === "write" && !executingNew) {
          // Old checkpoints have no binding to the approved write receiver.
          // They may inspect an existing receipt but cannot authorize a resend.
          const reconcile = inspectGap || expired || !state.pending.recoveryKey ? receiptOnly : tool.recover;
          if (!reconcile) {
            save(
              "uncertain",
              expired
                ? "deadline_reconciliation_required"
                : "no_reconciliation",
            );
            return state;
          }
          value = reconcile(args, operation);
        } else value = tool.execute(args, operation, state.question);
        state.observations.push({ tool: name, operation, value });
        save("ready", "observed");
      } catch (e) {
        if (e instanceof LostReply) return state; // durable pending record already exists
        if (e instanceof Refusal) {
          if (tool.effect === "write" && !executingNew &&
            (e.message === "receipt_history_unverified" || e.message === "operation_not_committed")) {
            if (!inspectGap) save("uncertain", "receipt_history_unverified", "receipt_history_unverified");
            return state;
          }
          if (inspectGap) return state; // A denied lookup cannot overturn the unresolved outcome.
          const unconfirmed = tool.effect === "write" && !executingNew;
          save(unconfirmed ? "uncertain" : "failed", e.message);
          return state;
        }
        throw e;
      }
      newProposal = undefined;
      if (options.pauseAfter === "observed") return state;
      continue;
    }
    if (Date.now() >= state.deadline) {
      save("failed", "deadline");
      return state;
    }
    if (state.turn >= state.maxTurns) {
      save("failed", "turn_limit");
      return state;
    }
    const request = assemble(state, app);
    state.turn++;
    // Only the worker that wins this revision may send the request. A crash
    // between reservation and dispatch still consumes the slot.
    save("model_pending", "model_attempt_reserved");
    let reply: Reply;
    try {
      reply = parseReply(await modelUntil(model, request, state.deadline));
    } catch (e) {
      if (!(e instanceof Refusal)) {
        save(remainingModelBudget(state) ? "ready" : "failed", "model_error");
        throw e;
      }
      save("failed", e.message);
      return state;
    }
    if (Date.now() >= state.deadline) {
      save("failed", "deadline");
      return state;
    }
    if (reply.kind === "wait") {
      save("waiting", "needs_input", reply.question);
      return state;
    }
    if (reply.kind === "finish") {
      if (!app.complete(reply.answer, state.observations, state.question)) {
        save("failed", "unsupported_completion");
        return state;
      }
      save("finished", "verified", reply.answer);
      return state;
    }
    const proposedTool = app.tools.find(tool => tool.name === reply.tool);
    if (!proposedTool) {
      save("failed", "unknown_tool");
      return state;
    }
    if (proposedTool.effect === "write" && !proposedTool.recoveryKey) {
      save("failed", "missing_recovery_key");
      return state;
    }
    state.pending = {
      tool: reply.tool,
      effect: proposedTool.effect,
      recoveryKey: proposedTool.recoveryKey,
      ...(proposedTool.effect === "write" && options.pauseAfter === "proposed" ? { dispatchWithheld: true as const } : {}),
      args: reply.args,
      operation: id + ":" + state.turn,
    };
    save("pending", "proposed");
    if (options.pauseAfter === "proposed") return state;
    newProposal = { operation: state.pending.operation, revision };
  }
}

// Use after establishing that the previous worker should no longer own this
// turn. A concurrent late reply cannot commit against the superseded revision.
export function abandonModelAttempt(journal: Journal, id: string, expectedTurn: number): State {
  const { state, revision } = journal.read(id);
  if (state.phase !== "model_pending" || state.turn !== expectedTurn)
    throw new Refusal("model_attempt_changed");
  state.phase = remainingModelBudget(state) ? "ready" : "failed";
  journal.commit(id, revision, state, {
    runId: id, turn: state.turn, phase: state.phase, code: "model_outcome_unknown",
  });
  return state;
}

// Older drivers could mark an interrupted write failed/unknown_tool. An
// operator supplies the verified original application. Only its read-only
// receipt lookup is allowed; absence of proof leaves the checkpoint intact.
export function inspectLegacyFailure(journal: Journal, id: string, app: Application): State {
  const { state, revision } = journal.read(id);
  const pending = state.pending;
  if (state.phase !== "failed" || !pending || pending.effect !== undefined ||
      journal.events(id).at(-1)?.code !== "unknown_tool")
    throw new Refusal("legacy_inspection_not_applicable");
  const tool = app.tools.find(candidate => candidate.name === pending.tool);
  if (tool?.effect !== "write" || !tool.inspect) throw new Refusal("no_receipt_reader");
  const value = tool.inspect(pending.args, pending.operation);
  state.observations.push({ tool: pending.tool, operation: pending.operation, value });
  state.phase = "ready";
  delete state.pending;
  delete state.message;
  journal.commit(id, revision, state, {
    runId: id, turn: state.turn, phase: "ready", code: "observed",
    tool: pending.tool, operation: pending.operation,
  });
  return state;
}

// Render this pair together. The run and model turn survive a restart,
// including for older waiting checkpoints that predate question IDs.
export function pendingQuestion(state: State): { id: string; text: string } {
  if (state.phase !== "waiting" || !state.message)
    throw new Refusal("input_not_expected");
  return { id: state.runId + ":question:" + state.turn, text: state.message };
}

export function supplyInput(
  journal: Journal,
  id: string,
  questionId: string,
  answer: string,
): void {
  if (!questionId || typeof answer !== "string" || !answer.trim())
    throw new Refusal("input_not_expected");
  for (;;) {
    const { state, revision } = journal.read(id);
    const accepted = state.messages?.find(message => message.inReplyTo === questionId);
    if (accepted) {
      if (accepted.content !== answer) throw new Refusal("answer_conflict");
      return;
    }
    const question = pendingQuestion(state);
    if (questionId !== question.id) throw new Refusal("wrong_question");
    state.messages ??= [{ role: "user", content: state.question }];
    state.messages.push(
      { role: "assistant", content: question.text },
      { role: "user", content: answer, inReplyTo: questionId },
    );
    // Tool authorization and deterministic checks use only user-supplied text.
    state.question += "\n" + answer;
    state.phase = "ready";
    delete state.message;
    try {
      journal.commit(id, revision, state, {
        runId: id, turn: state.turn, phase: "ready", code: "input_received",
      });
      return;
    } catch (error) {
      if (!(error instanceof CheckpointChanged)) throw error;
      // A competing answer won the revision. Read its receipt before deciding.
    }
  }
}
