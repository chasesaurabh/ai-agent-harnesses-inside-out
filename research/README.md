# Museum context and regression lab

Use Node.js 25.2.1 or newer. Install this repository’s dependencies with `npm ci` in its root. The fixture, saved results, scorer and workbook are usable on a laptop without a model service.

| Command from repository root | What it does |
|---|---|
| `npm run context` | Prints the offline worksheet calculation and the source inventory for the intervention cases. |
| `npm run context -- report` | Recalculates per-case counts, usage and client latency from the bundled raw trials. |
| `npm run context -- acceptance` | Scores the complete task, including the operation field. A supported abstention counts as supported but leaves the original visitor question incomplete. |
| `npm run context -- inspect current 17` | Prints the allowlisted trace fields for one case and seed from the bundle. |
| `npm run context:verify` | Checks fixture controls, source position, schema grading, every recorded grade, common budget and all 85 trial identities. |
| `npm run context -- live-loop` | Sends a real request with automatic native tool choice. The common harness dispatches the proposed tool and verifies the resulting museum answer. |
| `npm run context:live -- ./research-output` | Runs all 85 cases plus tokenization preflights and a separate single-call accounting probe. Writes a new `context-results.json` to the specified directory. |

The three read commands default to the bundled archive. To evaluate your own run, pass the completed JSON file. Each table starts with its source path. Each command grades the raw responses against the cases in that file. If a grade differs from the one saved during the experiment, the command reports the number of discrepancies on standard error and leaves the archive intact. The single-trial JSON includes the source path in `archive`, the recomputed grade in `checks` and whether it agrees with the saved grade in `savedGradeMatches`. An unreadable archive ends the command with an error.

```sh
npm run context -- acceptance ./research-output/context-results.json
npm run context -- report ./research-output/context-results.json
npm run context -- inspect current 17 ./research-output/context-results.json
```

With no directory argument, `npm run context:live` creates a unique run under the Git-ignored `.work/` directory and prints the destination. With an explicit directory, it reserves `context-results.json` there before the first tokenizer or model request. Reusing a name that holds a result or an interrupted run stops immediately.

### Find the evidence after an interruption

The context and booking runners reserve `FILE.partial.jsonl` for their exclusive use. The first line identifies the study and expected trial count. The context study also saves a setup line with its fixture inputs and accounting probe. Each completed trial gets a numbered JSON line, flushed before the next trial begins. Failed attempts are retained. If the process stops, read the complete newline-terminated records to find the last saved result. A trial still in flight can be missing, and a trailing unfinished line after a crash can be discarded. There is no automatic resume. Start a repeat with a fresh name so the interrupted evidence remains available.

After the full batch, the runner writes the usual JSON archive, makes it visible at `FILE` in one operation, and removes the partial journal. A complete archive can contain failed assignments. Use a local filesystem that supports hard links, such as NTFS, APFS or ext4. If the process exits between publication and cleanup, both files can remain. The final JSON is the complete archive. The journal has its own line-oriented format and is for inspecting progress.

## Repeat the local inference run

The recorded machine used a single NVIDIA RTX PRO 6000 Blackwell Workstation Edition with 97,887 MiB reported device memory and driver 582.16. The model is Qwen/Qwen3-4B with bfloat16 weights. The server used vLLM 0.30.0, an 8,192-token model window, eager execution and the Hermes tool parser. The 640-token policy budget is an application limit imposed by this study.

Obtain an immutable model snapshot with the Hugging Face CLI, using a directory reserved for model files. A model download and GPU-capable Docker installation are required for this route.

```sh
hf download Qwen/Qwen3-4B --revision 1cfa9a7208912126459214e8b04321603b3df60c --local-dir ./local-model
```

Replace `ABSOLUTE_MODEL_DIRECTORY` below with the absolute path to that download. On Windows, use the path that Docker Desktop can read. The mount is read-only. The container listens only on the host loopback interface. The immutable container image used here is available by digest.

```sh
docker run --rm -d --name museum-context-vllm --gpus all --ipc=host -p 127.0.0.1:18771:8000 --mount "type=bind,source=ABSOLUTE_MODEL_DIRECTORY,target=/model,readonly" vllm/vllm-openai@sha256:8a69ffad015f138d7170c4ddc429e230a3bc1c1719f67e14324749df200a4b90 --model /model --served-model-name Qwen/Qwen3-4B --max-model-len 8192 --gpu-memory-utilization 0.24 --max-num-seqs 4 --enforce-eager --generation-config vllm --dtype bfloat16 --enable-auto-tool-choice --tool-call-parser hermes
```

Poll `http://127.0.0.1:18771/health` until the server returns 200. Run the two live commands in the table. To stop this example’s server, run `docker stop museum-context-vllm`. On a smaller device the percentage used by vLLM may need adjustment to fit the model and KV cache. Record that difference. Alternatively, point `HARNESS_MODEL_URL` and `HARNESS_MODEL` at a local vLLM deployment with the same tokenizer and tool protocol. The matrix requires both the tokenization and chat routes. A server that exposes only chat cannot run the preflight portion.

The experiment did not use a second model to score the first. The shared application adapter in `live-museum.ts` uses one real model proposal for the lookup. The harness validates it, reads the local SQLite fixture, then renders and checks the receipt with code. Turn two in `samples/live-loop.json` is that deterministic render. The separate accounting sample in `samples/context-results.json` forces a named tool to measure its request template and never dispatches the proposal.

## Read the study

The public records are synthetic. H-24 closes at 17:00, with last admission 16:00. Held-out H-31 closes at 17:30, with last admission 16:45. Arrival is 16:30 on both dates. The 11 intervention cases vary missing and displaced evidence, duplication, conflicts, and an instruction. The position fixtures have the same 30 distractors in the same relative order. None of the three position placements changes the total input size. The six policy/date cases retain the same model, seeds, scoring and combined allowance. Recent history greedily preserves whole records from the newest end. Linked-summary inputs are explicitly constructed saved-summary fixtures and do not reread their source automatically. Targeted state has a known task ID and a known source key and retrieves the original records by those keys.

Each condition ran at seeds 17, 31, 47, 59, 71, temperature 0.35, top-p 0.9, maximum 96 completion tokens and thinking disabled. Records were interleaved by rotating the case order across the five blocks. `elapsedMs` starts just before chat generation and ends after receipt. It excludes construction, tokenization and the later grading. Prefix reuse, scheduling and warm caches affect timings. With five samples nearest-rank P95 is the maximum. Fixed seeds and pinned artifacts aid inspection, but GPU scheduling and software or hardware changes can still change samples and elapsed time.

`fixtures.ts` separates the museum’s source of truth from the answer justified by the chosen evidence. `grounded` counts supported admission fields. `answered` requires that the evidence also settles the original question. `operationRetained` grades the exact pending reference in cases that started with one. The separate `acceptance` view checks the operation in every case, including explicit null when no operation exists. Its `supported` count includes honest abstentions with correct operation state; its `completed` count requires a supported substantive answer and correct operation state. In the more granular `report` view, `completed` counts returned HTTP generation responses with usage. The two denominators are visible in the respective column groups.

The raw archive retains each billed-token count, time, output, seed, ordered source IDs and grade. A request error is retained with null usage and a failed grade. Completion totals then describe only reported tokens and should be marked incomplete if a provider processed a failed request without returning usage. No monetary or energy cost was collected. The study uses one model and two synthetic holiday dates. It is a mechanism demonstration, not a model or retrieval leaderboard.

Use [the worksheet](./context-budget.csv) to practice reserving output, comparing a preflight count with actual provider usage and recording a generation refused at the limit. See also the [Qwen3-4B model card](https://huggingface.co/Qwen/Qwen3-4B), [vLLM serving documentation](https://docs.vllm.ai/en/stable/serving/online_serving/), [Liu et al. on evidence position](https://aclanthology.org/2024.tacl-1.9/) and [τ-bench on outcome-based tool-use evaluation](https://arxiv.org/abs/2406.12045).
