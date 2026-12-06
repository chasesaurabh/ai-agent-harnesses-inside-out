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
  messages?: Message[];
  phase: Phase;
  turn: number;
  maxTurns: number;
  deadline: number;
  observations: Observation[];
  pending?: { tool: string; args: Fields; operation: string };
  message?: string;
}
export interface Tool {
  name: string;
  definition: Fields;
  effect: "read" | "write";
  execute(args: Fields, operation: string, question?: string): Fields;
  // For a write, a restart uses its application-specific reconciliation contract.
  recover?(args: Fields, operation: string): Fields;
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
    if (!row || row.revision !== revision) throw Error("checkpoint changed");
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
      if (result.changes !== 1) throw Error("checkpoint changed");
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
    messages: structuredClone(state.messages ?? [{ role: "user", content: state.question }]),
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
  options: { pauseAfter?: "proposed" | "observed" } = {},
): Promise<State> {
  let executingNew = false;
  for (;;) {
    const checkpoint = journal.read(id);
    const state = checkpoint.state;
    let revision = checkpoint.revision;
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
    if (state.phase !== "ready" && state.phase !== "pending") return state;
    if (state.phase === "pending" && state.pending) {
      const { tool: name, args, operation } = state.pending;
      const tool = app.tools.find((t) => t.name === name);
      if (!tool) {
        save("failed", "unknown_tool");
        return state;
      }
      // An expired write may already have landed. Do not send another write here.
      const expired = Date.now() >= state.deadline;
      if (expired && (executingNew || tool.effect === "read")) {
        save("failed", "deadline");
        return state;
      }
      try {
        let value: Fields;
        if (tool.effect === "write" && !executingNew) {
          const reconcile = expired ? tool.inspect : tool.recover;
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
          const unconfirmed = tool.effect === "write" && !executingNew &&
            e.message !== "operation_not_committed";
          save(unconfirmed ? "uncertain" : "failed", e.message);
          return state;
        }
        throw e;
      }
      executingNew = false;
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
    state.pending = {
      tool: reply.tool,
      args: reply.args,
      operation: id + ":" + state.turn,
    };
    save("pending", "proposed");
    if (options.pauseAfter === "proposed") return state;
    executingNew = true;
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

export function supplyInput(
  journal: Journal,
  id: string,
  answer: string,
): void {
  const { state, revision } = journal.read(id);
  if (state.phase !== "waiting" || !state.message || !answer.trim())
    throw new Refusal("input_not_expected");
  state.messages ??= [{ role: "user", content: state.question }];
  state.messages.push(
    { role: "assistant", content: state.message },
    { role: "user", content: answer },
  );
  // Tool authorization and deterministic checks use only user-supplied text.
  state.question += "\n" + answer;
  state.phase = "ready";
  delete state.message;
  journal.commit(id, revision, state, {
    runId: id,
    turn: state.turn,
    phase: "ready",
    code: "input_received",
  });
}
