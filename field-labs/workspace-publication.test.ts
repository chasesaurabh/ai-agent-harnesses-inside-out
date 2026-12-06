import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { SiteWorkspace } from "./workspace.ts";

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "draft-publication-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = join(root, "site.git");
  const ws = SiteWorkspace.create(repo);
  const git = (...args: string[]) => execFileSync("git", ["--git-dir", repo, ...args],
    { encoding: "utf8", windowsHide: true }).trim();
  return { ws, repo, git };
}

// Freeze Git's two timestamp fields in separate staging processes so this
// reader case is independent of machine speed and second boundaries.
const worker = `
  import child from "node:child_process";
  import { syncBuiltinESMExports } from "node:module";
  const original = child.execFileSync;
  child.execFileSync = (exe, args, options) => {
    if (exe === "git" && args.includes("commit-tree")) {
      const date = "2030-01-01T00:00:00Z";
      options = {...options, env: {...options.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date}};
    }
    return original(exe, args, options);
  };
  syncBuiltinESMExports();
  const { SiteWorkspace } = await import(process.argv[1]);
  new SiteWorkspace(process.argv[2]).stage("editor", process.argv[3], "welcome.md", "Winter walk.");
`;
async function identicalDrafts(ws: SiteWorkspace, repo: string) {
  const names = ["january", "february"];
  for (const name of names) ws.begin("editor", name);
  const moduleUrl = new URL("./workspace.ts", import.meta.url).href;
  await Promise.all(names.map(name => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", worker, moduleUrl, repo, name], { windowsHide: true })));
  const [january, february] = names.map(name => ws.review("editor", name));
  assert.equal(january.draft, february.draft, "the two named refs share one commit");
  return { january, february };
}

test("publishing one of two identical named drafts leaves the sibling editable after restart", async t => {
  const { ws, repo } = workspace(t);
  const { january, february } = await identicalDrafts(ws, repo);
  const receipt = ws.publish("editor", "january", january);
  const resumed = new SiteWorkspace(repo);
  assert.throws(() => resumed.stage("editor", "january", "welcome.md", "Late"), /sealed/);
  resumed.stage("editor", "february", "welcome.md", "Spring walk.", february.draft);
  assert.equal(resumed.review("editor", "february").changes[0].after, "Spring walk.");
  assert.equal(resumed.publish("editor", "january", january), receipt);
  assert.equal(resumed.live()["welcome.md"], "Winter walk.");
});

test("a review or undo receipt cannot be borrowed by the other named draft", async t => {
  const { ws, repo } = workspace(t);
  const { january, february } = await identicalDrafts(ws, repo);
  assert.throws(() => ws.publish("editor", "february", january), /review is stale/);
  const receipt = ws.publish("editor", "january", january);
  assert.throws(() => ws.publish("editor", "february", february), /review is stale/);
  assert.throws(() => ws.undo("editor", "february", receipt), /no matching published change/);
  assert.equal(ws.live()["welcome.md"], "Winter walk.");
});

test("a blocked publication marker prevents both publication and sealing", t => {
  const { ws, repo } = workspace(t);
  ws.begin("editor", "guide");
  ws.stage("editor", "guide", "welcome.md", "Winter walk.");
  const approved = ws.review("editor", "guide");
  const lock = join(repo, "refs", "workspace", "publications", "editor", "guide.lock");
  writeFileSync(lock, "", { flag: "wx" });
  try {
    assert.throws(() => ws.publish("editor", "guide", approved), /pointer changed/);
    assert.equal(ws.live()["welcome.md"], "Welcome to the museum.\n");
    assert.equal(ws.review("editor", "guide").draft, approved.draft);
  } finally { unlinkSync(lock); }
  assert.equal(new SiteWorkspace(repo).publish("editor", "guide", approved), approved.draft);
});

test("legacy ambiguous histories need a named decision and preserve an old undo receipt", async t => {
  const { ws, repo, git } = workspace(t);
  const { january } = await identicalDrafts(ws, repo);
  const completed = ws.publish("editor", "january", january);
  const undo = ws.undo("editor", "january", completed);
  // Recreate pre-ledger storage: draft heads, site history, and a commit-keyed undo.
  git("update-ref", "refs/undo-receipts/" + completed, undo);
  git("update-ref", "-d", "refs/workspace/undos/editor/january");
  for (const id of ["january", "february"]) git("update-ref", "-d", "refs/workspace/publications/editor/" + id);
  ws.externalEdit("welcome.md", "Winter walk.");
  const reopened = new SiteWorkspace(repo);
  assert.throws(() => reopened.stage("editor", "february", "welcome.md", "Later"), /needs evidence/);
  for (const [id, decision] of [["january", "published"], ["february", "open"]] as const) {
    reopened.recordLegacyDecision("editor", id, reopened.review("editor", id), decision);
  }
  assert.equal(reopened.undo("editor", "january", completed), undo);
  assert.equal(reopened.live()["welcome.md"], "Winter walk.");
  reopened.stage("editor", "february", "welcome.md", "Next season.");
  assert.throws(() => reopened.stage("editor", "january", "welcome.md", "Next season."), /sealed/);
});
