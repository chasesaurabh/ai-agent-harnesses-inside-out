import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localProcessEnv } from "./process-env.ts";

export const pages = ["hours.md", "access.md", "welcome.md"] as const;
export type Page = (typeof pages)[number];
type Tree = Record<Page, string>;
type Change = { page: Page; before: string; after: string };
export type Review = {
  owner: string;
  id: string;
  draft: string;
  site: string;
  base: string;
  changes: Change[];
  conflicts: Page[];
};
const initial: Tree = {
  "hours.md": "Holiday hours\nDoors open at 10:00.\nLast admission pending.\n",
  "access.md": "Visitor access\nUse the main gate.\n",
  "welcome.md": "Welcome to the museum.\n",
};
const siteRef = "refs/heads/site";
// Object ID of the empty blob in this SHA-1 exercise repository. An open
// draft's publication ref points here; a sealed one's points to its commit.
const openDraft = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const publicationRef = (owner: string, id: string) => "refs/workspace/publications/" + owner + "/" + id;
const undoRef = (owner: string, id: string) => "refs/workspace/undos/" + owner + "/" + id;
function draftRef(owner: string, id: string) {
  if (![owner, id].every((x) => /^[a-z][a-z0-9-]{0,39}$/.test(x)))
    throw new Error("invalid draft identity");
  return "refs/heads/drafts/" + owner + "/" + id;
}
function changes(before: Tree, after: Tree): Change[] {
  return pages
    .filter((page) => before[page] !== after[page])
    .map((page) => ({ page, before: before[page], after: after[page] }));
}
function mergeText(
  base: string,
  live: string,
  proposed: string,
): string | undefined {
  if (base === live || live === proposed) return proposed;
  if (base === proposed) return live;
  const dir = mkdtempSync(join(tmpdir(), "museum-merge-"));
  const inputs = ["current", "base", "draft"].map((name) => join(dir, name));
  try {
    for (const [i, text] of [live, base, proposed].entries())
      writeFileSync(inputs[i], text);
    const result = spawnSync("git", ["merge-file", "--stdout", ...inputs], {
      encoding: "utf8",
      windowsHide: true,
      env: localProcessEnv(),
    });
    if (result.error) throw result.error;
    if (result.status === 0) return result.stdout;
    if (result.status !== null && result.status > 0 && result.status <= 127)
      return undefined;
    throw new Error("git could not compare the three versions");
  } finally {
    for (const path of inputs) {
      try {
        unlinkSync(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    rmdirSync(dir);
  }
}

// The live site is one Git ref over three real blobs. Readers can materialize any published tree.
// A single ref compare-and-swap publishes the entire batch. A crash may leave unreachable
// objects behind, but cannot expose half of the batch through the site ref.
export class SiteWorkspace {
  private directory: string;
  constructor(directory: string) {
    this.directory = directory;
  }
  static create(directory: string) {
    execFileSync(
      "git",
      [
        "init",
        "--quiet",
        "--bare",
        "--object-format=sha1",
        "--initial-branch=site",
        directory,
      ],
      { windowsHide: true, env: localProcessEnv() },
    );
    const ws = new SiteWorkspace(directory);
    const first = ws.commit(initial, undefined, "Initial museum pages");
    ws.update(siteRef, first, "0".repeat(40)); // A second initialization cannot replace the site.
    return ws;
  }
  private git(args: string[], input?: string) {
    return execFileSync(
      "git",
      [
        "--git-dir",
        this.directory,
        "-c",
        "user.name=Museum lab",
        "-c",
        "user.email=museum@example.invalid",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      {
        input,
        encoding: "utf8",
        windowsHide: true,
        env: localProcessEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  }
  private oid(ref: string) {
    return this.git(["rev-parse", "--verify", ref]).trim();
  }
  private update(ref: string, next: string, expected: string) {
    this.transaction([`update ${ref} ${next} ${expected}`]);
  }
  private transaction(commands: string[]) {
    try {
      this.git(["update-ref", "--stdin"], commands.join("\n") + "\n");
    } catch {
      throw new Error("workspace pointer changed or unavailable; review again");
    }
  }
  private recorded(ref: string) {
    return this.git(["for-each-ref", "--format=%(objectname)", ref]).trim();
  }
  private publication(owner: string, id: string, draft: string) {
    const marker = publicationRef(owner, id);
    const recorded = this.recorded(marker);
    if (recorded) return recorded;
    const live = this.oid(siteRef);
    if (this.inHistory(draft, live))
      throw new Error("legacy publication needs evidence for this named draft");
    // A legacy draft outside site history was never published by the old
    // append-only site API. Recheck all heads while adopting it.
    this.git(["hash-object", "-w", "--stdin"], "");
    this.transaction([`verify ${siteRef} ${live}`, `verify ${draftRef(owner, id)} ${draft}`,
      `create ${marker} ${openDraft}`]);
    return openDraft;
  }
  private commit(tree: Tree, parent: string | undefined, message: string) {
    const entries = pages.map((page) => {
      const blob = this.git(
        ["hash-object", "-w", "--stdin"],
        tree[page],
      ).trim();
      return "100644 blob " + blob + "\t" + page + "\n";
    });
    const root = this.git(["mktree"], entries.join("")).trim();
    return this.git([
      "commit-tree",
      root,
      ...(parent ? ["-p", parent] : []),
      "-m",
      message,
    ]).trim();
  }
  private read(ref: string): Tree {
    return Object.fromEntries(
      pages.map((page) => [page, this.git(["show", ref + ":" + page])]),
    ) as Tree;
  }
  live() {
    return this.read(this.oid(siteRef));
  }
  materialize(directory: string) {
    this.git(["worktree", "add", "--quiet", "--detach", directory, siteRef]);
  }
  begin(owner: string, id: string) {
    const ref = draftRef(owner, id);
    const live = this.oid(siteRef);
    const draft = this.commit(this.read(live), live, "Open working copy");
    this.git(["hash-object", "-w", "--stdin"], "");
    this.transaction([`verify ${siteRef} ${live}`, `create ${ref} ${draft}`,
      `create ${publicationRef(owner, id)} ${openDraft}`]);
  }
  stage(
    owner: string,
    id: string,
    page: Page,
    text: string,
    expectedDraft?: string,
  ) {
    if (!pages.includes(page)) throw new Error("unknown site page");
    const ref = draftRef(owner, id);
    const head = this.oid(ref);
    if (expectedDraft !== undefined && expectedDraft !== head)
      throw new Error("workspace pointer changed or unavailable; review again");
    if (this.publication(owner, id, head) !== openDraft)
      throw new Error("published working copy is sealed; open another draft");
    const base = this.oid(head + "^");
    const tree = this.read(head);
    tree[page] = text;
    const next = this.commit(tree, base, "Save proposed edits");
    this.transaction([`verify ${publicationRef(owner, id)} ${openDraft}`, `update ${ref} ${next} ${head}`]);
  }
  externalEdit(page: Page, text: string) {
    if (!pages.includes(page)) throw new Error("unknown site page");
    const live = this.oid(siteRef);
    const tree = this.read(live);
    tree[page] = text;
    this.update(siteRef, this.commit(tree, live, "Independent editor"), live);
  }
  review(owner: string, id: string): Review {
    const draft = this.oid(draftRef(owner, id));
    const base = this.oid(draft + "^");
    const site = this.oid(siteRef);
    const edits = changes(this.read(base), this.read(draft));
    const live = this.read(site);
    const conflicts = edits
      .filter((c) => mergeText(c.before, live[c.page], c.after) === undefined)
      .map((c) => c.page);
    return { owner, id, draft, site, base, changes: edits, conflicts };
  }
  private verifyReview(owner: string, id: string, reviewed: Review, checkLive = true) {
    if (
      reviewed.owner !== owner ||
      reviewed.id !== id ||
      reviewed.draft !== this.oid(draftRef(owner, id)) ||
      (checkLive && reviewed.site !== this.oid(siteRef)) ||
      reviewed.base !== this.oid(reviewed.draft + "^")
    ) {
      throw new Error("review is stale");
    }
    const actual = changes(this.read(reviewed.base), this.read(reviewed.draft));
    if (JSON.stringify(reviewed.changes) !== JSON.stringify(actual))
      throw new Error("review text changed");
  }
  private inHistory(draft: string, site: string) {
    try {
      this.git(["merge-base", "--is-ancestor", draft, site]);
      return true;
    } catch (e) {
      if ((e as { status?: number }).status === 1) return false;
      throw e;
    }
  }
  // For an imported workspace whose old refs share a published commit, an
  // operator must identify the named draft from an independent release record.
  recordLegacyDecision(owner: string, id: string, reviewed: Review, decision: "open" | "published") {
    this.verifyReview(owner, id, reviewed);
    if (!this.inHistory(reviewed.draft, reviewed.site) || !["open", "published"].includes(decision))
      throw new Error("expected an ambiguous legacy publication");
    this.git(["hash-object", "-w", "--stdin"], "");
    const marker = publicationRef(owner, id);
    const value = decision === "open" ? openDraft : reviewed.draft;
    const prior = this.recorded(marker);
    if (prior === value) return;
    if (prior) throw new Error("draft publication state already recorded");
    const commands = [`verify ${draftRef(owner, id)} ${reviewed.draft}`,
      `verify ${siteRef} ${reviewed.site}`, `create ${marker} ${value}`];
    if (decision === "published") {
      const oldUndoRef = "refs/undo-receipts/" + reviewed.draft;
      const oldUndo = this.recorded(oldUndoRef);
      commands.push(`verify ${oldUndoRef} ${oldUndo || "0".repeat(40)}`);
      if (oldUndo) commands.push(`create ${undoRef(owner, id)} ${oldUndo}`);
    }
    this.transaction(commands);
  }
  rebase(
    owner: string,
    id: string,
    reviewed: Review,
    resolutions: Partial<Tree> = {},
  ) {
    this.verifyReview(owner, id, reviewed);
    if (this.publication(owner, id, reviewed.draft) !== openDraft)
      throw new Error("published working copy is sealed");
    const live = this.read(reviewed.site);
    // Recompute every change from immutable objects rather than trusting caller-supplied diff text.
    const edits = changes(this.read(reviewed.base), this.read(reviewed.draft));
    const conflicts: Page[] = [];
    for (const edit of edits) {
      const merged = mergeText(edit.before, live[edit.page], edit.after);
      if (merged === undefined) {
        conflicts.push(edit.page);
        const choice = resolutions[edit.page];
        if (typeof choice !== "string")
          throw new Error("resolve conflict in " + edit.page);
        live[edit.page] = choice;
      } else live[edit.page] = merged;
    }
    if (Object.keys(resolutions).some((p) => !conflicts.includes(p as Page)))
      throw new Error("unexpected resolution");
    const next = this.commit(
      live,
      reviewed.site,
      "Reconcile with current site",
    );
    this.transaction([`verify ${siteRef} ${reviewed.site}`,
      `verify ${publicationRef(owner, id)} ${openDraft}`,
      `update ${draftRef(owner, id)} ${next} ${reviewed.draft}`]);
  }
  publish(owner: string, id: string, approved: Review) {
    this.verifyReview(owner, id, approved, false);
    const marker = publicationRef(owner, id);
    const prior = this.publication(owner, id, approved.draft);
    if (prior === approved.draft && approved.base === approved.site) return prior;
    if (prior !== openDraft) throw new Error("published working copy is sealed");
    if (approved.site !== approved.base)
      throw new Error("rebase and approve a fresh review");
    try {
      if (this.oid(siteRef) !== approved.site) throw new Error("review is stale");
      this.transaction([`verify ${draftRef(owner, id)} ${approved.draft}`,
        `update ${siteRef} ${approved.draft} ${approved.site}`,
        `update ${marker} ${approved.draft} ${openDraft}`]);
    } catch (error) {
      if (this.recorded(marker) !== approved.draft) throw error;
    }
    return approved.draft;
  }
  undo(owner: string, id: string, receipt: string) {
    const draft = this.oid(draftRef(owner, id));
    if (receipt !== draft)
      throw new Error("receipt does not match owned draft");
    if (this.publication(owner, id, draft) !== receipt)
      throw new Error("no matching published change");
    const marker = undoRef(owner, id);
    const recorded = () => this.recorded(marker);
    const priorUndo = recorded();
    if (priorUndo) return priorUndo;
    const current = this.oid(siteRef);
    if (!this.inHistory(receipt, current))
      throw new Error("no matching published change in current site history");
    const before = this.read(this.oid(receipt + "^"));
    const after = this.read(receipt);
    const live = this.read(current);
    const candidate = { ...live };
    for (const edit of changes(before, after)) {
      const restored = mergeText(edit.after, live[edit.page], edit.before);
      if (restored === undefined)
        throw new Error("undo conflicts in " + edit.page);
      candidate[edit.page] = restored;
    }
    const undo = changes(live, candidate).length
      ? this.commit(candidate, current, "Undo reviewed museum edits")
      : current;
    // Publish the site and its receipt together. A retry must never undo a later editor's identical wording.
    const siteAction =
      undo === current
        ? `verify ${siteRef} ${current}`
        : `update ${siteRef} ${undo} ${current}`;
    try {
      this.git(
        ["update-ref", "--stdin"],
        [siteAction, `create ${marker} ${undo}`, ""].join("\n"),
      );
      return undo;
    } catch {
      const concurrent = recorded();
      if (concurrent) return concurrent;
      throw new Error("workspace pointer changed or unavailable; review again");
    }
  }
}
