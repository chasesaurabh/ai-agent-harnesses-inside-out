import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { definitions, instructions } from "../providers/protocol.ts";
import type {
  Call,
  Data,
  Exchange,
  Reply,
  Session,
} from "../providers/protocol.ts";

const schema = fileURLToPath(
  new URL("./decision.schema.json", import.meta.url),
);
const actions = new Set(["speak", ...definitions.map((tool) => tool.name)]);
type Turn = { role: string; content: unknown };

export function codexCommand() {
  if (process.env.CODEX_EXECUTABLE)
    return { executable: process.env.CODEX_EXECUTABLE, prefix: [] as string[] };
  if (process.platform === "win32") {
    for (const folder of (process.env.PATH || "")
      .split(delimiter)
      .filter(Boolean)) {
      const native = join(folder, "codex.exe");
      if (existsSync(native))
        return { executable: native, prefix: [] as string[] };
      const entry = join(
        folder,
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      );
      if (existsSync(entry))
        return { executable: process.execPath, prefix: [entry] };
    }
  }
  return { executable: "codex", prefix: [] as string[] };
}

export function parseDecision(
  text: string,
  turn: number,
): Pick<Reply, "text" | "calls"> {
  return decisionValue(JSON.parse(text), turn);
}

function decisionValue(value: unknown, turn: number): Pick<Reply, "text" | "calls"> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Expected one decision.");
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).sort().join(",") !== "action,booking,message,slot" ||
    typeof row.action !== "string" ||
    !actions.has(row.action) ||
    typeof row.booking !== "string" ||
    typeof row.slot !== "string" ||
    typeof row.message !== "string"
  )
    throw Error("Invalid decision fields.");
  if (row.action === "speak") {
    if (row.booking || row.slot || !row.message.trim())
      throw Error("Malformed visitor message.");
    return { text: row.message, calls: [] };
  }
  if (
    row.message ||
    !row.booking ||
    (row.action === "list_slots" ? Boolean(row.slot) : !row.slot)
  )
    throw Error("Malformed tool proposal.");
  return {
    text: "",
    calls: [
      {
        id: "codex-" + turn,
        name: row.action,
        args:
          row.action === "list_slots"
            ? { booking: row.booking }
            : { booking: row.booking, slot: row.slot },
      },
    ],
  };
}

// The CLI runs in an empty, read-only working directory. Only the application can change the museum.
export async function getDecision(
  prompt: string,
  model: string,
  allowedActions: string[],
) {
  const working = await mkdtemp(join(tmpdir(), "museum-codex-"));
  try {
    const { executable, prefix } = codexCommand();
    const decisionSchema = JSON.parse(await readFile(schema, "utf8"));
    decisionSchema.properties.action.enum = allowedActions;
    const activeSchema = join(working, "decision.schema.json");
    await writeFile(activeSchema, JSON.stringify(decisionSchema));
    const params = [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--model",
      model,
      "-c",
      'model_reasoning_effort="high"',
      "--output-schema",
      activeSchema,
      "--json",
      "-",
    ];
    const lines = await new Promise<string>((resolve, reject) => {
      const child = spawn(executable, [...prefix, ...params], {
        cwd: working,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 120_000,
      });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (s: string) => {
        stdout += s;
      });
      child.once("error", () =>
        reject(Error("Codex executable could not start.")),
      );
      child.stdin.on("error", () => {});
      child.once("close", (code) => {
        if (code !== 0) reject(Error("Codex did not complete the turn."));
        else resolve(stdout);
      });
      child.stdin.end(prompt);
    });
    let message = "";
    let usage: Data | null = null;
    for (const line of lines.split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      if (
        event.type === "item.completed" &&
        event.item?.type === "agent_message"
      )
        message = event.item.text;
      if (
        event.type === "item.completed" &&
        [
          "command_execution",
          "mcp_tool_call",
          "file_change",
          "web_search",
        ].includes(event.item?.type)
      )
        throw Error("Unexpected external tool use in a decision turn.");
      if (event.type === "turn.completed") usage = event.usage ?? null;
    }
    if (!message) throw Error("Missing structured model decision.");
    return { message, usage };
  } finally {
    await rm(working, { recursive: true, force: true });
  }
}

export function codexSession(
  model: string,
  exchanges: Exchange[],
  decide = getDecision,
): Session {
  const history: Turn[] = [];
  let turn = 0;
  let offered = definitions.map((tool) => tool.name);
  let required = false;
  return {
    offerTools(names, requireTool) {
      offered = [...names];
      required = requireTool;
    },
    user(text: string) {
      history.push({ role: "visitor", content: text });
    },
    results(results: { call: Call; value: Data }[]) {
      for (const result of results)
        history.push({ role: "tool", content: result });
    },
    async next() {
      const request = {
        instructions,
        tools: definitions.filter((tool) => offered.includes(tool.name)),
        history: structuredClone(history),
      };
      const allowedActions = required ? [...offered] : ["speak", ...offered];
      const prompt =
        "You are the decision component of an application. Work only from the supplied transcript. " +
        "Return exactly one structured next action. Use speak to address the visitor. Empty strings fill unused fields. " +
        "Use message only for speak, booking only for a tool, and slot only for move_booking or check_move. " +
        "Your host dispatches proposals. Do not execute commands, browse, or invoke Codex tools.\n" +
        JSON.stringify(request);
      const sent = { prompt, allowedActions };
      turn++;
      let failure = "decision_unavailable";
      try {
        const response = await decide(prompt, model, allowedActions);
        failure = "invalid_json";
        const value: unknown = JSON.parse(response.message);
        failure = "invalid_decision";
        const decision = decisionValue(value, turn);
        exchanges.push({ request: sent, response: { decision: value, usage: response.usage } });
        history.push({ role: "assistant", content: decision });
        return { ...decision, reportedModel: null, usage: response.usage };
      } catch {
        // Provider errors, parser messages and rejected input can contain private text.
        exchanges.push({ request: sent, response: { failure } });
        throw Error("Decision turn failed: " + failure);
      }
    },
  };
}
