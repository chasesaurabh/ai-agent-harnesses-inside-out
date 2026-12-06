/** The harness consumes decisions and observations; the adapter owns the native conversation. */
export type Data = Record<string, unknown>;
export interface Call {
  id: string;
  name: string;
  args: unknown;
}
export interface Reply {
  text: string;
  calls: Call[];
  usage: Data | null;
  reportedModel: string | null;
}
export interface Session {
  user(text: string): void;
  next(): Promise<Reply>;
  results(results: { call: Call; value: Data }[]): void;
  offerTools?(names: string[], requireTool: boolean): void;
}
export const instructions = [
  "You are the museum booking assistant. Use the tools for booking facts. Look up the requested booking first.",
  "When two times are available ask which time the visitor wants and show both in 24-hour format. Never choose a time on the visitor's behalf.",
  "After the visitor chooses, ask for confirmation. A separate approval control authorizes a change.",
  "After confirmed approval, use move_booking. If the receipt is missing use check_move to establish its status.",
  "Do not claim success without a verified result. Report the confirmed time in 24-hour format.",
  "When unavailable, say that the booking is unavailable for this request. Do not speculate about a booking or its owner.",
].join(" ");
function definition(
  name: string,
  description: string,
  properties: Record<string, string>,
) {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(properties).map(([key, description]) => [
          key,
          { type: "string", description },
        ]),
      ),
      required: Object.keys(properties),
      additionalProperties: false,
    },
  };
}
export const definitions = [
  definition("list_slots", "Read the available times for this booking.", {
    booking: "Booking reference supplied by the visitor.",
  }),
  definition(
    "move_booking",
    "Move a booking only after the visitor chooses and confirms.",
    { booking: "Booking reference.", slot: "Offered time, HH:MM." },
  ),
  definition(
    "check_move",
    "Check the receipt of this session's previously attempted move.",
    { booking: "Booking reference.", slot: "Chosen time, HH:MM." },
  ),
];
export interface Exchange {
  request: unknown;
  response: unknown;
}
type Wire = Record<string, unknown>;
interface LocalMessage {
  role: "assistant";
  content?: string | null;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}
interface LocalResponse {
  model?: string;
  choices?: { finish_reason: string; message: LocalMessage }[];
  usage?: Data;
}
export function localEndpoint(env: NodeJS.ProcessEnv): URL {
  const endpoint = new URL(
    "/v1/chat/completions",
    env.HARNESS_MODEL_URL ?? "http://127.0.0.1:18771",
  );
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) ||
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw Error("Use a loopback URL for the local model.");
  }
  return endpoint;
}
function parseArgs(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}
/** Store the actual native messages. Only the service can authorize a proposed call. */
export function localSession(
  model: string,
  exchange: (body: Wire) => Promise<LocalResponse>,
  seed = 17,
): Session {
  const messages: (Wire | LocalMessage)[] = [
    { role: "system", content: instructions },
  ];
  let offered = definitions,
    required = false;
  return {
    offerTools(names, requireTool) {
      offered = definitions.filter((d) => names.includes(d.name));
      required = requireTool;
    },
    user(text) {
      messages.push({ role: "user", content: text });
    },
    async next() {
      const response = await exchange({
        model,
        messages,
        ...(offered.length
          ? { tools: offered.map((d) => ({ type: "function", function: d })) }
          : {}),
        ...(required && offered.length === 1
          ? {
              tool_choice: {
                type: "function",
                function: { name: offered[0].name },
              },
            }
          : {}),
        max_tokens: 512,
        temperature: 0.3,
        seed,
        chat_template_kwargs: { enable_thinking: false },
      });
      const choice = response.choices?.[0];
      if (
        !choice ||
        !["stop", "tool_calls"].includes(choice.finish_reason) ||
        choice.message?.role !== "assistant"
      )
        throw Error("Incomplete chat response.");
      const message = choice.message;
      messages.push(message);
      const calls = (message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function.name,
        args: parseArgs(call.function.arguments),
      }));
      const ids = new Set<string>();
      for (const c of calls) {
        if (
          !c.name ||
          typeof c.name !== "string" ||
          !c.id ||
          typeof c.id !== "string" ||
          ids.has(c.id)
        )
          throw Error("Invalid tool call identity.");
        ids.add(c.id);
      }
      if (typeof message.content !== "string" && message.content != null)
        throw Error("Invalid assistant text.");
      const text = message.content ?? "";
      if (!calls.length && !text.trim())
        throw Error("Empty provider response.");
      return {
        text,
        calls,
        usage: response.usage ?? null,
        reportedModel: response.model ?? null,
      };
    },
    results(results) {
      for (const { call, value } of results)
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: JSON.stringify(value),
        });
    },
  };
}
export function liveSession(
  model: string,
  exchanges: Exchange[],
  seed: number,
): Session {
  const endpoint = localEndpoint(process.env);
  return localSession(
    model,
    async (body) => {
      const record: Exchange = {
        request: structuredClone(body),
        response: null,
      };
      exchanges.push(record);
      const result = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(90_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!result.ok) {
        record.response = { httpStatus: result.status };
        throw Error("HTTP " + result.status);
      }
      const response = (await result.json()) as LocalResponse;
      // The experiment disables thinking. Only emit synthetic conversations from this exercise.
      record.response = structuredClone(response);
      return response;
    },
    seed,
  );
}
