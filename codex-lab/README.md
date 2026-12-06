# Follow a Codex booking decision

The TypeScript application owns the museum, simulator, permission checks and service effects. It asks Codex CLI to emit one schema-constrained proposal at a time. Each turn starts a fresh, ephemeral CLI process with a read-only sandbox and the accumulated synthetic transcript. Tool availability is expressed in the prompt and output schema. The application interprets the result and dispatches it. The booking availability lookup crosses a real MCP stdio connection to a separate service process.

## Replay a recording

From the source root, run:

```console
npm run booking:codex:replay -- codex-lab/samples/sol-full.json
npm run booking:codex:replay -- codex-lab/samples/sol-scoped.json
npm run booking:providers -- report codex-lab/samples/sol-scoped.json
```

Replay compares the complete next application prompt and its allowed action names to the recording, then supplies the recorded structured response and runs the actual museum again. It checks the service audit, event order and delivered answer for each assignment. You can do this without starting Codex. The samples contain synthetic visitor messages and CLI usage counts. They omit private reasoning, credentials and CLI session identifiers.

A rejected turn keeps its request and one failure code: `invalid_json` for unparseable input, `invalid_decision` for a value that fails the decision contract, or `decision_unavailable` when the bridge gets no decision. The recorder discards the rejected text, raw exception and response metadata. Replay recreates the failure with a harmless input or transport error. It checks the exchange count and resulting audit alongside the successful exchanges. A study can exit with code 2 for unsuccessful assignments while its recording replays successfully.

## Capture a new run

The release also includes a stage-specific GPT-5.6-Terra CLI batch, `codex-lab/samples/terra-scoped.json`, and a separate four-assignment GPT-6.2 Astra high desktop chat exercise, `codex-lab/samples/astra-desk.json`. Use the same replay command with either filename. The desktop exercise relayed each next prompt to a Codex desktop agent. The chat participant supplied one JSON decision to the waiting terminal; the local program ran the actual tools. Its recorded model label identifies the selected chat participant. The desktop handoff has a different timing boundary from the automated CLI runs. To repeat the turn-by-turn exercise, run `npm run booking:desk -- MODEL_LABEL my-desktop-run.json` and relay each prompt and structured reply.

Install Codex CLI and complete its normal sign-in. Check `codex --version` and `codex login status`. Choose a model enabled for your installation. The following opt-in command uses three repetitions of four cases and writes a new file. Choose a new filename for each run. The CLI and desktop bridge reserve it before the first decision. If interrupted, inspect `FILE.partial.jsonl` for completed assignments. The final JSON appears when every scheduled assignment has been recorded. See [how to read the progress journal](../research/README.md#find-the-evidence-after-an-interruption).

```console
npm run booking:codex -- gpt-5.6-sol my-booking-run.json 3 stage-scoped
```

Use `full-menu` to offer all three tools throughout the assignment. A complete batch with an unsuccessful assignment returns exit code 2 after writing the archive and printing the score. A local start or transport error is reported separately. On Windows the launcher recognizes a native executable or the standard npm installation on PATH. For a custom installation, set `CODEX_EXECUTABLE` to the absolute path of its native executable. The experiment uses high reasoning effort, the requested model name and a fresh process for each decision. The CLI event stream supplies usage; the captured decision message does not independently report a model version. Elapsed times include process startup and model calls.
