import { drive, initial, MemoryJournal, pendingQuestion, Refusal, supplyInput } from "../src/harness.ts";
import type { Application, Fields, Model, Observation } from "../src/harness.ts";

export const DESK_TITLE = "Field Guide to City Trees";
export type Access = "guest" | "archivist";
export interface Edition {
  id: string;
  title: string;
  year: number;
  shelf: string;
  copies: number;
  revision: number;
  restricted: boolean;
}

const inventory: Edition[] = [
  { id: "L-101", title: DESK_TITLE, year: 2018, shelf: "East", copies: 2, revision: 1, restricted: false },
  { id: "L-102", title: DESK_TITLE, year: 2024, shelf: "West", copies: 0, revision: 1, restricted: false },
  { id: "L-103", title: DESK_TITLE, year: 1991, shelf: "Archive", copies: 1, revision: 1, restricted: true },
  { id: "L-201", title: "Pocket Guide to Street Trees", year: 2024, shelf: "South", copies: 4, revision: 1, restricted: false },
];

export class Catalogue {
  private rows = new Map(inventory.map(row => [row.id, { ...row }]));
  listCalls = 0;
  admittedReads = 0;

  options(title: string, access: Access) {
    this.listCalls++;
    return [...this.rows.values()]
      .filter(row => row.title === title && (!row.restricted || access === "archivist"))
      .map(({ id, year }) => ({ id, year }));
  }

  current(id: string, title: string, access: Access) {
    const row = this.rows.get(id);
    if (!row || row.title !== title || (row.restricted && access !== "archivist")) {
      throw new Refusal("edition_unavailable");
    }
    return { ...row };
  }

  read(id: string, title: string, access: Access): Fields {
    const { year, shelf, copies, revision } = this.current(id, title, access);
    this.admittedReads++;
    return { id, title, year, shelf, copies, revision };
  }

  // Fixture control used by a librarian in a test. The model has no such tool.
  setCopies(id: string, copies: number) {
    const row = this.rows.get(id);
    if (!row || !Number.isSafeInteger(copies) || copies < 0) throw Error("invalid fixture update");
    this.rows.set(id, { ...row, copies, revision: row.revision + 1 });
  }
}

// The UI appends a single picker selection on its own line, in this exact form.
export function selectedEdition(question: string): string | undefined {
  const last = question.split("\n").at(-1);
  return /^Edition (L-\d+)$/.exec(last ?? "")?.[1];
}

function toolDefinition(name: string, field?: string) {
  return {
    name,
    inputSchema: {
      type: "object",
      properties: field ? { [field]: { type: "string", pattern: "^L-[0-9]+$" } } : {},
      required: field ? [field] : [],
      additionalProperties: false,
    },
  };
}

function display(id: string, year: number, shelf: string, copies: number) {
  return id + " (" + year + "), " + shelf + ": " + copies + " available.";
}

export function libraryApp(catalogue: Catalogue, title: string, access: Access): Application {
  return {
    tools: [
      {
        name: "list_editions", effect: "read", definition: toolDefinition("list_editions"),
        execute(args) {
          if (Object.keys(args).length !== 0) throw new Refusal("bad_list_arguments");
          return { options: catalogue.options(title, access) };
        },
      },
      {
        name: "read_edition", effect: "read", definition: toolDefinition("read_edition", "id"),
        execute(args, _operation, question) {
          if (Object.keys(args).length !== 1 || typeof args.id !== "string" || !/^L-\d+$/.test(args.id)) {
            throw new Refusal("bad_read_arguments");
          }
          if (args.id !== selectedEdition(question ?? "")) throw new Refusal("wrong_edition");
          return catalogue.read(args.id, title, access);
        },
      },
    ],
    complete(answer, observations, question) {
      const id = selectedEdition(question);
      const observed = observations.at(-1);
      if (!id || observed?.tool !== "read_edition" || observed.value.id !== id) return false;
      let row: Edition;
      try {
        row = catalogue.current(id, title, access);
      } catch (error) {
        if (error instanceof Refusal) return false;
        throw error;
      }
      const v = observed.value;
      return row.revision === v.revision && row.title === v.title &&
        row.year === v.year && row.shelf === v.shelf && row.copies === v.copies &&
        answer === display(row.id, row.year, row.shelf, row.copies);
    },
  };
}

// Scripted model double. The list and detail receipt come from the application.
export const deskModel: Model = request => {
  const id = selectedEdition(request.question);
  const previous: Observation | undefined = request.observations.at(-1);
  if (id && previous?.tool === "read_edition" && previous.value.id === id) {
    const r = previous.value;
    return { kind: "finish", answer: display(id, Number(r.year), String(r.shelf), Number(r.copies)) };
  }
  if (id) return { kind: "act", tool: "read_edition", args: { id } };
  if (previous?.tool === "list_editions") {
    const options = previous.value.options as { id: string; year: number }[];
    const labels = options.map(option => option.year + " (" + option.id + ")").join(", ");
    return { kind: "wait", question: labels ? "Choose an edition: " + labels : "Choose a different catalogue title." };
  }
  return { kind: "act", tool: "list_editions", args: {} };
};

export async function runLibraryWorkshop() {
  const catalogue = new Catalogue();
  const app = libraryApp(catalogue, DESK_TITLE, "guest");
  const log = new MemoryJournal();
  const id = "library";
  log.create(initial(id, "Is a copy available?", 5));
  const waiting = await drive(log, id, app, deskModel);
  supplyInput(log, id, pendingQuestion(waiting).id, "Edition L-102");
  const finished = await drive(log, id, app, deskModel);

  const stale = new MemoryJournal();
  stale.create(initial("return", "Edition L-102"));
  await drive(stale, "return", app, deskModel, { pauseAfter: "observed" });
  catalogue.setCopies("L-102", 1);
  const refused = await drive(stale, "return", app, deskModel);
  const refreshed = new MemoryJournal();
  refreshed.create(initial("refresh", "Edition L-102"));
  const current = await drive(refreshed, "refresh", app, deskModel);
  return {
    clarification: waiting.message, original: finished.message,
    events: log.events(id).map(e => [e.turn, e.code]),
    stalePhase: refused.phase, staleReason: stale.events("return").at(-1)?.code,
    refreshed: current.message, catalogueListCalls: catalogue.listCalls,
    admittedReads: catalogue.admittedReads,
  };
}
