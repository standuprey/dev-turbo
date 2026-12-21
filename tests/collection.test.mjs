import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { epicCollection, collectionForEpic, epicClosePreview, nextEpic, nextEpicHint, promotePendingEpic, readFeatureStatus, resolveT2Project } from "../dt.mjs";

const DIRECTION = `# Directions

## 1. Instruments and plugin host (new)

Stub pair today.

## 2. Offline render and stems

Nothing offline exists yet.

## 3. Project history

Versioned saves.

`;
const historyLine = (text) => text.split("\n").find((l) => /^## 1\./.test(l));

// umbrella (T2 collection) + one current epic T1 (all tickets done) + one pending epic T1.
async function fixture(t, { currentDone = true } = {}) {
  const base = await mkdtemp(join(tmpdir(), "dt-collection-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repoDir = join(base, "repo");
  const featuresBase = join(base, "features");
  const ctx = { featuresBase, root: repoDir, mainRoot: repoDir };
  await mkdir(join(repoDir, "docs"), { recursive: true });
  await writeFile(join(repoDir, "docs", "direction.md"), DIRECTION);
  await writeFile(join(repoDir, "docs", "history.md"), "");
  await writeFile(join(repoDir, "README.md"), "carma is mine. Instruments and plugin host ships here.");
  const umbrella = join(featuresBase, "carma");
  await mkdir(umbrella, { recursive: true });
  await writeFile(join(umbrella, "feature.json"), JSON.stringify({ slug: "carma", tier: "T2", type: "cli" }));
  await writeFile(join(umbrella, "epics.json"), JSON.stringify({ version: 1, epics: [
    { n: 1, title: "Instruments and plugin host", slug: "instruments", state: "current" },
    { n: 2, title: "Offline render and stems", slug: "render", state: "pending" },
    { n: 3, title: "Project history", slug: "project-history", state: "pending" },
  ] }));
  await writeFile(join(umbrella, "progress.json"), JSON.stringify({
    version: 1, updated: "", next: "build the current epic", blockers: [], todo: [],
    gates: { G0: { state: "approved", at: "2026-12-20T00:00Z" }, G2: { state: "approved", at: "2026-12-20T00:00Z" } }, issues: [], tickets: {},
  }));
  const child = join(featuresBase, "instruments");
  await mkdir(join(child, "tickets"), { recursive: true });
  await writeFile(join(child, "feature.json"), JSON.stringify({ slug: "instruments", tier: "T1", type: "cli" }));
  await writeFile(join(child, "tickets", "00.md"), '---\nid: "00"\ntitle: "Instruments registry"\n---\n');
  await writeFile(join(child, "progress.json"), JSON.stringify({
    version: 1, updated: "2026-12-20T00:00Z", next: "", blockers: [], todo: [],
    gates: { G0: { state: "approved" }, G2: { state: "approved" } }, issues: [],
    tickets: { "00": { status: currentDone ? "done" : "todo", verification: "workspace tests green" } },
  }));
  return { ctx, base, featuresBase, umbrella, child, repoDir };
}

test("a T2 collection exposes its manifest: current epic, pending epics, child projects", async (t) => {
  const { ctx } = await fixture(t);
  const col = epicCollection(ctx, "carma");
  assert.equal(col.current.slug, "instruments");
  assert.equal(col.current.n, 1);
  assert.deepEqual(col.pending.map((e) => e.slug), ["render", "project-history"]);
  assert.deepEqual(col.closed, []);
  assert.equal(epicCollection(ctx, "instruments"), null, "a T1 epic is not a collection itself");
  // Reverse lookup: the child T1 knows its umbrella; standalone T1s know none.
  assert.deepEqual(collectionForEpic(ctx, "render"), { umbrella: "carma", epic: { n: 2, title: "Offline render and stems", slug: "render", state: "pending" } });
  assert.equal(collectionForEpic(ctx, "instruments").umbrella, "carma");
  assert.equal(collectionForEpic(ctx, "no-such-project"), null);
});

test("a T2 without a manifest stays legacy inline and still closes the old way", async (t) => {
  const { ctx, base, featuresBase } = await fixture(t);
  const repoDir = join(base, "repo-legacy");
  const legacyCtx = { featuresBase, root: repoDir, mainRoot: repoDir };
  await mkdir(join(repoDir, "docs"), { recursive: true });
  await writeFile(join(repoDir, "docs", "direction.md"), DIRECTION);
  await writeFile(join(repoDir, "docs", "history.md"), "");
  const legacy = join(featuresBase, "legacy");
  await mkdir(join(legacy, "tickets"), { recursive: true });
  await writeFile(join(legacy, "feature.json"), JSON.stringify({ slug: "legacy", tier: "T2", type: "service" }));
  await writeFile(join(legacy, "tickets", "00.md"), '---\nid: "00"\ntitle: "Inline epic"\n---\n');
  await writeFile(join(legacy, "progress.json"), JSON.stringify({ gates: { G2: { state: "approved" } }, tickets: { "00": { status: "done" } } }));
  assert.equal(epicCollection(ctx, "legacy"), null, "no manifest means legacy inline layout");
  const closed = nextEpic(legacyCtx, "legacy", { quiet: true });
  assert.deepEqual(closed.closed, { n: 1, title: "Instruments and plugin host (new)" }, "legacy close keeps its raw roadmap title");
  assert.equal(existsSync(join(legacy, "epics", "1-instruments-and-plugin-host", "tickets", "00.md")), true);
  const after = await readFile(join(repoDir, "docs", "direction.md"), "utf8");
  assert.equal(/^## 1\./.test(after), false, "legacy close still prunes the roadmap");
});

test("nextEpic on a collection archives the current epic's whole T1 project and promotes the next", async (t) => {
  const { ctx, repoDir, featuresBase, umbrella, child } = await fixture(t);
  const before = await readFile(join(repoDir, "docs", "direction.md"), "utf8");
  const preview = epicClosePreview(ctx, "carma");
  assert.equal(preview.tier, "T2");
  assert.equal(preview.closed.n, 1);
  assert.match(preview.closed.history, /00 Instruments registry/);
  assert.equal(preview.next.n, 2);
  assert.equal(preview.next.slug, "render");

  const result = nextEpic(ctx, "carma", { quiet: true });
  assert.deepEqual(result.closed, { n: 1, title: "Instruments and plugin host" });
  assert.equal(result.next.slug, "render");
  assert.equal(result.complete, false);

  // Roadmap pruned and history appended.
  const after = await readFile(join(repoDir, "docs", "direction.md"), "utf8");
  assert.equal(/^## 1\./.test(after), false);
  assert.match(after, /^## 2\. Offline render and stems/m);
  const history = await readFile(join(repoDir, "docs", "history.md"), "utf8");
  assert.match(historyLine(history), /^## 1\. Instruments and plugin host \(closed \d{4}-\d{2}-\d{2}\)/);
  assert.match(history, /00 Instruments registry: workspace tests green/);

  // The child T1 project moved under the umbrella's archive, with its identity preserved.
  assert.equal(existsSync(child), false);
  const archived = join(umbrella, "epics", "1-instruments-and-plugin-host");
  assert.equal(existsSync(join(archived, "feature.json")), true);
  assert.equal(existsSync(join(archived, "progress.json")), true);
  assert.equal(existsSync(join(archived, "tickets", "00.md")), true);

  // Manifest: instruments closed, render promoted to current, its pending folder created.
  const manifest = JSON.parse(await readFile(join(umbrella, "epics.json"), "utf8"));
  assert.equal(manifest.epics.find((e) => e.slug === "instruments").state, "closed");
  assert.equal(manifest.epics.find((e) => e.slug === "render").state, "current");
  assert.equal(manifest.epics.find((e) => e.slug === "project-history").state, "pending");
  assert.equal(existsSync(join(featuresBase, "render", "tickets")), true);
  // The umbrella keeps its own approved gates and points at the next approval.
  const upProg = JSON.parse(await readFile(join(umbrella, "progress.json"), "utf8"));
  assert.equal(upProg.gates.G2.state, "approved");
  assert.match(upProg.next, /approve the next epic/);
  assert.match(upProg.next, /project render/);
});

test("an epic with an open ticket cannot close; a second close of the same epic no-ops", async (t) => {
  const { ctx, repoDir } = await fixture(t, { currentDone: false });
  assert.throws(() => epicClosePreview(ctx, "carma"), /still has open ticket/);
  assert.throws(() => nextEpic(ctx, "carma"), /still has open ticket/);

  const { ctx: ctx2, repoDir: repo2 } = await fixture(t);
  nextEpic(ctx2, "carma", { quiet: true });
  const before = await readFile(join(repo2, "docs", "history.md"), "utf8");
  const again = nextEpic(ctx2, "carma", { quiet: true });
  assert.equal(again.closed, null, "already-archived epic is not re-recorded");
  assert.equal(again.next.slug, "render");
  assert.equal(await readFile(join(repo2, "docs", "history.md"), "utf8"), before);
  assert.equal(epicClosePreview(ctx2, "carma").closed, null, "preview of an already-closed epic reports the next one");
});

test("a collection umbrella's board is its current epic's, never stale inline tickets", async (t) => {
  const { ctx, umbrella, featuresBase } = await fixture(t);
  // Stale legacy inline tickets inside the umbrella folder must not surface as the board.
  await mkdir(join(umbrella, "tickets"), { recursive: true });
  await writeFile(join(umbrella, "tickets", "99.md"), '---\nid: "99"\ntitle: "Stale inline"\n---\n');
  const upProg = JSON.parse(await readFile(join(umbrella, "progress.json"), "utf8"));
  upProg.tickets = { "99": { status: "review" } };
  await writeFile(join(umbrella, "progress.json"), JSON.stringify(upProg));
  const d = readFeatureStatus(ctx, "carma");
  assert.deepEqual(d.tickets.map((x) => x.id), ["00"], "board comes from the current epic's T1 project");
  assert.equal(d.prog.tickets["00"].status, "done");
  assert.equal(d.collection.current.slug, "instruments");
  assert.equal(existsSync(join(featuresBase, "instruments", "progress.json")), true);
});

test("resolveT2Project finds the collection umbrella from a child epic or without a selection", async (t) => {
  const { ctx } = await fixture(t);
  assert.equal(resolveT2Project(ctx, "instruments"), "carma");
  assert.equal(resolveT2Project(ctx, "render"), "carma");
  assert.equal(resolveT2Project(ctx, ""), "carma");
  assert.equal(resolveT2Project(ctx, "carma"), "carma");
});

test("a collection close validates the roadmap and lists ticket outcomes when verification is absent", async (t) => {
  const { ctx, repoDir, child } = await fixture(t);
  await writeFile(join(child, "tickets", "00.md"), '---\nid: "00"\ntitle: "Instruments registry"\n---\n\n## Outcome\n\nShips the registry and host seam.\n');
  const progress = JSON.parse(await readFile(join(child, "progress.json"), "utf8"));
  delete progress.tickets["00"].verification;
  await writeFile(join(child, "progress.json"), JSON.stringify(progress));
  await writeFile(join(repoDir, "docs", "history.md"), "## 8. Earlier work (closed 2026-12-01)\n\n- old\n");
  const preview = epicClosePreview(ctx, "carma");
  assert.match(preview.closed.history, /^## 9\. Instruments and plugin host \(closed/);
  assert.match(preview.closed.history, /- 00 Instruments registry: Ships the registry and host seam\./);
  // A roadmap whose first entry disagrees with the manifest current epic refuses to close.
  await writeFile(join(repoDir, "docs", "direction.md"), "## 1. Something else\n\n## 2. Offline render and stems\n");
  assert.throws(() => epicClosePreview(ctx, "carma"), /align epics\.json/);
  assert.throws(() => nextEpic(ctx, "carma"), /align epics\.json/);
});

test("approving a pending epic promotes it to current only when it is next in build order", async (t) => {
  const { ctx } = await fixture(t);
  const umbrella = join(ctx.featuresBase, "carma");
  // The first epic is still current: out-of-turn promotion of render is refused.
  assert.equal(promotePendingEpic(ctx, "render"), false);
  // Once nothing is current (e.g. after a close), the next pending epic may be promoted.
  const manifest = JSON.parse(await readFile(join(umbrella, "epics.json"), "utf8"));
  manifest.epics[0].state = "closed";
  await writeFile(join(umbrella, "epics.json"), JSON.stringify(manifest));
  assert.equal(promotePendingEpic(ctx, "render"), true);
  assert.equal(collectionForEpic(ctx, "render").epic.state, "current");
  // A second promotion is refused while render is current.
  assert.equal(promotePendingEpic(ctx, "project-history"), false);
  assert.equal(collectionForEpic(ctx, "project-history").epic.state, "pending");
  // A closed epic is never re-promoted.
  assert.equal(promotePendingEpic(ctx, "instruments"), false);
});

test("nextEpicHint suggests /dt-next-epic on both a T2 collection umbrella and its current child T1 when all tickets are done", async (t) => {
  const { ctx } = await fixture(t, { currentDone: true });
  assert.match(nextEpicHint(readFeatureStatus(ctx, "carma")), /next epic: 2 Offline render and stems.*\/dt-next-epic/);
  assert.match(nextEpicHint(readFeatureStatus(ctx, "instruments")), /next epic: 2 Offline render and stems.*\/dt-next-epic/);
  const { ctx: openCtx } = await fixture(t, { currentDone: false });
  assert.equal(nextEpicHint(readFeatureStatus(openCtx, "carma")), "");
  assert.equal(nextEpicHint(readFeatureStatus(openCtx, "instruments")), "");
});
