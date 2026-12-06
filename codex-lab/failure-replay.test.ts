import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Exchange } from "../providers/protocol.ts";
import { codexSession } from "./session.ts";

const canary = "synthetic-private-text-to-discard";
const desk = fileURLToPath(new URL("./desk.ts", import.meta.url));
const replay = fileURLToPath(new URL("./replay.ts", import.meta.url));
const lookup = JSON.stringify({action:"list_slots", booking:"B-17", slot:"", message:""});
const responses = [lookup, JSON.stringify({action:"speak", message:canary}), canary, "null", "{}"];
const marker = "Enter one JSON object with string fields action, booking, slot, message.";

test("unavailable decisions preserve the attempted turn without raw transport details", async () => {
  const exchanges: Exchange[] = [];
  const session = codexSession("synthetic", exchanges, async () => { throw Error(canary); });
  session.user("Synthetic museum visitor");
  await assert.rejects(session.next(), /decision_unavailable/);
  assert.equal(exchanges.length, 1);
  assert.deepEqual(exchanges[0].response, {failure:"decision_unavailable"});
  assert.equal(JSON.stringify(exchanges).includes(canary), false);
});

test("failed desktop decisions replay, while a mismatched request or unknown failure fails verification", async t => {
  const dir = mkdtempSync(join(tmpdir(), "desk-failure-replay-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, "desk.json");
  const child = spawn(process.execPath, [desk, "synthetic", file], {timeout:60_000, windowsHide:true});
  let sent = 0, buffer = "", stderr = "", progress = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.stdout.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    if (!buffer.includes(marker)) return;
    buffer = "";
    // The next assignment starts only after the first result is journaled.
    if (sent === 2) progress = readFileSync(file + ".partial.jsonl", "utf8");
    child.stdin.write((responses[sent++] ?? "{}") + "\n");
  });
  const [status] = await once(child, "close");
  assert.equal(status, 2, stderr);
  assert.equal(sent, 5);
  assert.match(progress, /"failure":"invalid_decision"/);
  const contents = readFileSync(file, "utf8");
  assert.equal((progress + contents + stderr).includes(canary), false);
  const batch = JSON.parse(contents);
  assert.deepEqual(batch.runs.map((r:{trial:{exchanges:Exchange[]}}) => r.trial.exchanges.length), [2,1,1,1]);
  assert.deepEqual(batch.runs.map((r:{trial:{exchanges:Exchange[]}}) => r.trial.exchanges.at(-1)?.response),
    [{failure:"invalid_decision"}, {failure:"invalid_json"}, {failure:"invalid_decision"}, {failure:"invalid_decision"}]);
  for (const {trial} of batch.runs) {
    assert.equal(trial.failure, "transport_or_protocol_error");
    assert.equal(trial.complete, false);
    assert.equal(trial.audit.writes, 0);
  }
  function replayBatch(data: unknown) {
    const copy = join(dir, "replay.json");
    writeFileSync(copy, JSON.stringify(data));
    return spawnSync(process.execPath, [replay, copy], {encoding:"utf8", timeout:60_000});
  }
  const original = replayBatch(batch);
  assert.equal(original.status, 0, original.stderr);
  assert.equal(JSON.parse(original.stdout).turns, 5);
  const eofFile = join(dir, "closed-input.json");
  const closed = spawnSync(process.execPath, [desk, "synthetic", eofFile], {
    input:"", encoding:"utf8", timeout:60_000,
  });
  assert.equal(closed.status, 2, closed.stderr);
  const unavailable = JSON.parse(readFileSync(eofFile, "utf8"));
  for (const {trial} of unavailable.runs) {
    assert.equal(trial.exchanges.length, 1);
    assert.deepEqual(trial.exchanges[0].response, {failure:"decision_unavailable"});
  }
  const replayClosed = replayBatch(unavailable);
  assert.equal(replayClosed.status, 0, replayClosed.stderr);
  assert.equal(JSON.parse(replayClosed.stdout).turns, 4);
  for (const change of ["request", "unknown failure", "extra text", "missing turn"]) {
    const bad = structuredClone(unavailable);
    const exchanges = bad.runs[0].trial.exchanges;
    if (change === "request") exchanges[0].request.prompt = "wrong request";
    if (change === "unknown failure") exchanges[0].response.failure = "unknown_code";
    if (change === "extra text") exchanges[0].response.raw = canary;
    if (change === "missing turn") exchanges.pop();
    const result = replayBatch(bad);
    assert.notEqual(result.status, 0, change);
    assert.match(result.stderr, /exchange mismatch|turn count/);
    assert.equal(result.stderr.includes(canary), false);
  }
});
