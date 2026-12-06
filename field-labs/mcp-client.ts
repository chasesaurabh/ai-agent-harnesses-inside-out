import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Notice } from "../src/museum.ts";
import { localProcessEnv } from "./process-env.ts";

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const clock = (value: unknown): value is string =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
type Pending = {
  resolve: (value: Fields) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};
type Trace = { direction: "out" | "in"; message: object };
function textResult(result: Fields): string {
  const item =
    Array.isArray(result.content) && result.content.length === 1
      ? result.content[0]
      : null;
  if (!record(item) || item.type !== "text" || typeof item.text !== "string")
    throw new Error("Invalid MCP text result");
  if (result.isError === true) throw new Error("Lookup failed: " + item.text);
  return item.text;
}
export function readNoticeResult(text: string, date: string): Notice {
  const n: unknown = JSON.parse(text);
  if (
    !record(n) ||
    Object.keys(n).sort().join() !== "closes,date,id,lastEntry,opens" ||
    n.date !== date ||
    typeof n.id !== "string" ||
    !n.id ||
    !clock(n.closes) ||
    (n.opens !== null && (!clock(n.opens) || n.opens > n.closes)) ||
    (n.lastEntry !== null &&
      (!clock(n.lastEntry) ||
        n.lastEntry > n.closes ||
        (typeof n.opens === "string" && n.lastEntry < n.opens)))
  ) {
    throw new Error("Invalid notice for the requested date");
  }
  return {
    id: n.id,
    date,
    closes: n.closes,
    opens: n.opens,
    lastEntry: n.lastEntry,
  };
}
export class MuseumConnection {
  private child;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private stopped: Error | undefined;
  readonly trace: Trace[] = [];
  private closed: Promise<void>;
  constructor(dropAfterRead = false, visitor: "ada" | "ben" = "ada") {
    const file = fileURLToPath(new URL("./mcp-server.ts", import.meta.url));
    this.child = spawn(
      process.execPath,
      [
        file,
        "--visitor=" + visitor,
        ...(dropAfterRead ? ["--disconnect-after-read"] : []),
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env: localProcessEnv(),
      },
    );
    const input = createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });
    input.on("line", (line) => {
      try {
        const reply: unknown = JSON.parse(line);
        if (
          !record(reply) ||
          reply.jsonrpc !== "2.0" ||
          typeof reply.id !== "number" ||
          "result" in reply === "error" in reply
        )
          throw new Error("Invalid MCP response");
        const result = record(reply.result) ? reply.result : undefined;
        const error =
          record(reply.error) && typeof reply.error.message === "string"
            ? reply.error.message
            : undefined;
        if (result === undefined && error === undefined)
          throw new Error("Malformed MCP result");
        this.trace.push({ direction: "in", message: reply });
        const waiting = this.pending.get(reply.id);
        if (!waiting) return;
        this.pending.delete(reply.id);
        clearTimeout(waiting.timer);
        if (result !== undefined) waiting.resolve(result);
        else waiting.reject(new Error("MCP error: " + error));
      } catch {
        this.stop(new Error("Invalid response on MCP stdout"));
        this.child.kill();
      }
    });
    this.child.once("error", (error) => this.stop(error));
    this.child.stdin.on("error", (error) => this.stop(error));
    this.closed = new Promise((resolve) =>
      this.child.once("close", (code) => {
        this.stop(new Error("MCP disconnected (exit " + code + ")"));
        resolve();
      }),
    );
  }
  private stop(error: Error) {
    this.stopped = error;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }
  private write(message: object) {
    this.trace.push({ direction: "out", message });
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }
  request(method: string, params: object = {}): Promise<Fields> {
    if (this.stopped) return Promise.reject(this.stopped);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("MCP request timed out: " + method));
        this.child.kill();
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }
  async initialize() {
    const hello = await this.request("initialize", {
      protocolVersion: "2025-11-25",
      clientInfo: { name: "museum-reader", version: "2.0.0" },
      capabilities: {},
    });
    if (
      hello.protocolVersion !== "2025-11-25" ||
      !record(hello.capabilities) ||
      !record(hello.capabilities.tools)
    ) {
      throw new Error("Incompatible museum server");
    }
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    const list = await this.request("tools/list");
    if (
      !Array.isArray(list.tools) ||
      !list.tools.some((t: unknown) => record(t) && t.name === "lookup_notice")
    ) {
      throw new Error("Museum lookup missing");
    }
  }
  async lookup(date: string) {
    const result = await this.request("tools/call", {
      name: "lookup_notice",
      arguments: { date },
    });
    return readNoticeResult(textResult(result), date);
  }
  async close() {
    this.child.stdin.end();
    await this.closed;
  }
}
type Availability =
  | { status: "available"; slots: string[] }
  | { status: "unavailable" };
export async function openBookingLookup(owner: "ada" | "ben") {
  const connection = new MuseumConnection(false, owner);
  try {
    await connection.initialize();
  } catch (error) {
    await connection.close();
    throw error;
  }
  return {
    async lookup(booking: string): Promise<Availability> {
      const result = await connection.request("tools/call", {
        name: "lookup_booking_slots",
        arguments: { booking },
      });
      const data: unknown = JSON.parse(textResult(result));
      if (!record(data)) throw new Error("Invalid booking lookup result");
      if (data.status === "unavailable" && Object.keys(data).length === 1)
        return { status: "unavailable" };
      if (
        data.status === "available" &&
        Object.keys(data).length === 2 &&
        Array.isArray(data.slots) &&
        data.slots.every(clock)
      ) {
        return { status: "available", slots: data.slots };
      }
      throw new Error("Invalid booking lookup result");
    },
    close: () => connection.close(),
  };
}
export async function mcpDemo() {
  const first = new MuseumConnection(true);
  let interruption = "";
  try {
    await first.initialize();
    try {
      await first.lookup("2030-12-24");
    } catch (error) {
      interruption = (error as Error).message;
      if (!interruption.includes("exit 75")) throw error;
    }
    if (!interruption) throw new Error("fault did not interrupt read");
  } finally {
    await first.close();
  }
  const replacement = new MuseumConnection();
  try {
    await replacement.initialize();
    const notice = await replacement.lookup("2030-12-24");
    return {
      interruption,
      recovered: notice,
      firstConnection: first.trace,
      newConnection: replacement.trace,
    };
  } finally {
    await replacement.close();
  }
}
