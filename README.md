# AI Agent Harnesses, Inside Out

Build a model-directed loop around a fictional museum service. Inspect a proposed tool call before executing it, recover a booking after a lost reply, and keep a concurrent web edit when preparing a draft. The same loop also triages invoices against the current service record.

Use the [second-edition source release, book-v2.1.6](https://github.com/chasesaurabh/ai-agent-harnesses-inside-out/releases/tag/book-v2.1.6) for the restart-safe turn budget, question-specific replies, recoverable booking receipts, draft publication, preference renewal, planning with conflicting notices, evaluating booking choices and replaying rejected desktop decisions. The [previous workshop release](https://github.com/chasesaurabh/ai-agent-harnesses-inside-out/releases/tag/book-v2.1.0), the [initial second-edition release](https://github.com/chasesaurabh/ai-agent-harnesses-inside-out/releases/tag/book-v2.0.0) and [first-edition release](https://github.com/chasesaurabh/ai-agent-harnesses-inside-out/releases/tag/book-v1.1.0) remain available. Each release includes a source ZIP and checksum.

## Start here

Install Node.js 25.2.1 or a later compatible release with native TypeScript execution and `node:sqlite`. The core labs were exercised on Windows x64 with Node 25.2.1, SQLite 3.50.4 and npm 11.6.2. Installation fetches the locked TypeScript development dependencies. The museum exercises run locally with a scripted model and synthetic records. Node may print an experimental SQLite warning.

```console
npm ci
npm test
npm run lab -- opening
```

The first run prints `callsAfterProposal: 0`. A model-shaped reply proposed `lookup_notice`. Only the dispatcher contacts the museum. After a second scripted turn the application verifies the H-24 answer against the observation. Change the date to July 4, 2031 in a test and check that the application reports an unspecified last admission.

## Chapter map

The [six field labs](field-labs/README.md) accompany Chapters 6, 9 and 16–19. Begin with `npm run field -- planning`, then try `memory`, `workspace`, `mcp`, `portable` and `capacity`. Have Git available on PATH for the file-workspace lab. The [museum experiments](providers/README.md) compare a full tool menu with a workflow that requires a specific next action at certain stages. The [Codex experiments](codex-lab/README.md) use the same booking service and visitor. The traces can be replayed offline.

| Chapter | Run from the extracted source root | Inspect |
|---|---|---|
| 1–2 | `npm run lab -- opening`, then `npm run lab -- loop` | Source: [harness](src/harness.ts), [museum applications](src/museum.ts). Compare the dated lookup with a model asking which holiday the visitor means. |
| 3 | `npm run lab -- restart` | Compare a serialized next request before and after reopening SQLite. The journal, service state and request play different roles. |
| 4–6 | `npm run context`, `npm run context:verify` | Study the [context experiment](research/context.ts) and its [synthetic cases](research/fixtures.ts). The optional live adapter calls a compatible local inference service. |
| 7 | `npm run lab -- contracts` | Five independent refusals cover an invalid date, extra field, absent tool, wrong actor and invalid service result. |
| 8 | `npm run lab -- booking` | Three service contracts receive the same lost reply. Compare the journals and the SQLite move history. Run the separate-process drill below. |
| 9 | `npm run lab -- editing` | The live page changes while a draft is pending. Compare the two rejections, revised approval, actual saved draft and live row. |
| 10 | `npm run lab -- workers` | The same read-only tasks run with concurrency one and two. A cancellation drill checks sibling cleanup. A single coordinator creates the draft. Times include simulated I/O. |
| 11–12 | `npm test`, `npm run context` | Compare deterministic final state, bounded cancellation, events and the context evaluation’s scored model trials. |
| 13 | `npm run lab -- upgrade` | Read an old paused-work payload through a pinned version, migrate it, rehearse rollback and revoke its approval. The application checks the grant again. |
| 14 | `npm run lab -- operate` | Follow an operator’s write pause, concurrency limit, throttled retry and cancellation on a virtual clock. The example counts are synthetic. |
| 15 | `npm run capstone`, then `npm run lab -- takeover` | Start with the [editable candidate and on-call handover](exercises/invoice/README.md). Add your own regression test, repair the stale decision and compare the [maintainer’s answer](fixtures/maintainer-runbook.md). |
| 16 | `npm run field -- planning` | Follow the missing date, superseded source and partial answer when the read budget runs out. |
| 17 | `npm run booking:providers -- scripted` | Compare an approved move with a request for someone else's booking. Inspect what the visitor received and what the museum changed. |
| 18 | `npm run booking:providers -- scripted --mcp` | Trace a lookup across the process boundary, the visitor's choice, and the receipt after a lost reply. [Replay a recorded model run](providers/README.md). |
| 19 | `npm run field -- portable` | Inspect the checkpoint another worker can read and what it must check again when the service has changed. |

## Four transfer workshops

Run one workshop after each of the first four parts, from the same project root. Each uses synthetic data.

| Command | What you can verify |
|---|---|
| `npm run workshop -- library` | Identify the selected edition and verify its current availability. |
| `npm run workshop -- policy` | Determine which equipment-loan rule applied on an earlier date. |
| `npm run workshop -- delivery`, then `npm run field -- capacity` | Workshop III follows a lost delivery reply, two visitors competing for one seat, and a museum move that succeeds while a ride falls through. [Last-seat lab](field-labs/README.md#who-owns-the-last-place) |
| `npm run workshop -- cutover` | Decide which historical counts can be converted from cartons to individual pieces. |

### Interrupt the actual process after a commit

Choose a fresh disposable directory. Run one command at a time. The second command deliberately exits with status 75 before the receipt reaches the harness.

```console
npm run lab -- booking-stage prepare .work/booking
npm run lab -- booking-stage crash .work/booking
npm run lab -- booking-stage inspect .work/booking
npm run lab -- booking-stage recover .work/booking
```

After the crash, `runs.sqlite` holds the pending `move-7:1` intent. A separate database, `museum.sqlite`, holds one move and the new booking time. After recovery, the journal records a supported completion and the move count is still one. Use a new directory for each rehearsal.

If the service database was restored from a snapshot taken before that move, its receiver ID is unchanged. A missing receipt leaves the run `uncertain / receipt_history_unverified`. No write is sent. Return the intact history and run `recover` again to verify the receipt. An old `failed / operation_not_committed` journal also gets a receipt-only reconsideration. To compare a known pre-dispatch stop, prepare a fresh directory, run `hold` in place of `crash`, and then `recover`. The journal proves `operation_not_dispatched`. Run `node --test test/booking-restore.test.ts` for the side-by-side recovery test.

If the booking tool temporarily disappears, ordinary recovery keeps the operation pending until the original receiver and contract return. When upgrading a pre-2.1.3 rehearsal, first verify that the directory contains the original museum database. Use `npm run lab -- booking-stage recover-legacy .work/booking` to inspect an old pending move or an old `failed / unknown_tool` receipt. The legacy path never resends the booking change.

If the booking tool is temporarily missing, keep both databases and run the recovery step with the original museum service when it returns. To inspect a v2.1.2 journal that already recorded `failed / unknown_tool`, an operator must first identify the original service. With the original pair of lab databases, run `npm run lab -- booking-stage recover-legacy .work/booking`. It reads the service receipt before reopening the failed run. It makes no booking change.

When adding a write tool, give it a stable `recoveryKey` that identifies the receiver and its effect contract. Preserve the key across restarts of that receiver. Give a different receiver or incompatible contract its own key. The harness checks the key before dispatch and on recovery.

For a waiting conversation, display the text returned by `pendingQuestion(state)` and retain its ID with the form. On submission, call `supplyInput(journal, runId, questionId, answer)` with that stored ID. A delayed delivery then refers to the question the visitor actually saw.

With a SQLite viewer you can inspect these independently:

```sql
-- museum.sqlite
SELECT id, owner, slot FROM bookings;
SELECT operation, actor, booking, slot FROM moves;
-- runs.sqlite
SELECT id, revision, state FROM runs;
SELECT revision, event FROM events ORDER BY revision;
```

Each run has one driver. The journal uses compare-and-swap revisions; a production queue also needs durable driver ownership. A tool checks singleton actor permissions locally in each service call. Real deployments must authenticate callers before constructing their application and define a service-specific reconciliation contract. The local model protocol is intentionally small enough to follow in a debugger.

### Optional model experiment

`npm run context` displays the offline worksheet. `npm run context -- report` summarizes the archived trials, and `npm run context -- acceptance` scores the full decision, source, admission time and operation reference. Inspect one case with `npm run context -- inspect current 17`.

For `npm run context:live`, serve a compatible local model with vLLM’s `/tokenize` and `/v1/chat/completions` endpoints, chat templating and tool-call support. The adapter defaults to `http://127.0.0.1:18771` and `Qwen/Qwen3-4B`. Set `HARNESS_MODEL_URL` and `HARNESS_MODEL` to point at your own compatible local service. Run `npm run context -- live-loop` to feed a real tool proposal into the same read-only museum dispatcher used in the opening lab. After the lookup, a deterministic renderer formats the answer. The [saved live trace](research/samples/live-loop.json) distinguishes the model's proposal from the locally rendered answer. Model loading, GPU libraries and weights are separate from this source distribution. See the experiment’s [fixtures and scoring functions](research/fixtures.ts) before interpreting new results.

MIT-licensed source and synthetic exercise fixtures. No museum, visitor, booking or invoice in this project represents a real client.
