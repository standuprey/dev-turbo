import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, copyFile } from "node:fs/promises";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forceCloseTicket, readFeatureStatus, nextEpic, epicClosePreview, nextEpicHint } from "../dt.mjs";

test("force closure closes any ticket, started or not, and preserves unfinished work and remote records", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-close-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const ctx = { featuresBase: base }, folder = join(base, "demo"), file = join(folder, "progress.json");
  await mkdir(join(folder, "tickets"), { recursive: true });
  await writeFile(join(folder, "feature.json"), JSON.stringify({ slug: "demo", tier: "T2", type: "service" }));
  await writeFile(join(folder, "tickets", "00.md"), '---\nid: "00"\ntitle: First\n---\n');
  await writeFile(join(folder, "tickets", "01.md"), '---\nid: "01"\ntitle: Next\nblocked_by: ["00"]\n---\n');
  const saved = { status: "in_progress", claim: { owner: "other-session", checkout: "/checkout" },
    branch: "saved-branch", worktree: "/checkout", prs: [{ number: 123, state: "open" }], issues: [{ ref: "EX-123" }],
    verification: "Not tested", todo: ["Finish implementation"], blockers: ["Missing access"], next: "Keep building" };
  const original = { gates: { G2: { state: "approved" } }, blockers: ["Project blocker"], tickets: {
    "00": saved, "01": { status: "todo", claim: { owner: "peer", checkout: "/peer" } },
  } };
  await writeFile(file, JSON.stringify(original));
  const unchanged = await readFile(file, "utf8");
  for (const [id, reason] of [["00", ""], ["00", "  "], ["00", "x".repeat(401)], ["99", "Cancelled"], ["01", ""]]) {
    assert.throws(() => forceCloseTicket(ctx, "demo", id, reason));
    assert.equal(await readFile(file, "utf8"), unchanged);
  }
  assert.equal(readFeatureStatus(ctx, "demo").st["01"].blocked, true);
  forceCloseTicket(ctx, "demo", "00", "  No longer needed  ");
  const progress = JSON.parse(await readFile(file, "utf8")), closed = progress.tickets["00"];
  assert.equal(closed.status, "done");
  assert.equal(closed.claim, undefined);
  assert.equal(closed.next, undefined);
  assert.deepEqual(closed.acceptance, { state: "approved", forced: true, at: closed.updated, note: "No longer needed" });
  for (const key of ["branch", "worktree", "prs", "issues", "verification", "todo", "blockers"]) assert.deepEqual(closed[key], saved[key]);
  assert.deepEqual(progress.tickets["01"], original.tickets["01"]);
  assert.deepEqual(progress.gates, original.gates);
  assert.deepEqual(progress.blockers, original.blockers);
  assert.equal(readFeatureStatus(ctx, "demo").st["01"].blocked, false);
  assert.match(await readFile(join(folder, "tickets", "00.md"), "utf8"), /First/);
  const done = await readFile(file, "utf8");
  assert.throws(() => forceCloseTicket(ctx, "demo", "00", "Again"), /already closed/);
  assert.equal(await readFile(file, "utf8"), done);
  progress.tickets["00"].status = "review";
  await writeFile(file, JSON.stringify(progress));
  forceCloseTicket(ctx, "demo", "00", "Stop review");
  assert.equal(JSON.parse(await readFile(file, "utf8")).tickets["00"].status, "done");
  // A ticket that was never started can be force closed too; its claim is released.
  forceCloseTicket(ctx, "demo", "01", "Dropped");
  const dropped = JSON.parse(await readFile(file, "utf8")).tickets["01"];
  assert.equal(dropped.status, "done");
  assert.equal(dropped.claim, undefined);
  assert.deepEqual(dropped.acceptance, { state: "approved", forced: true, at: dropped.updated, note: "Dropped" });
});

test("force-closing the last ticket of a T2 epic does not auto-archive and hints /dt-next-epic", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-close-epic-"));
  const root = await mkdtemp(join(tmpdir(), "dt-close-epic-root-"));
  t.after(async () => { await rm(base, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); });
  const ctx = { featuresBase: base, root, mainRoot: root };
  const folder = join(base, "t2"), docs = join(root, "docs");
  await mkdir(join(folder, "tickets"), { recursive: true });
  await mkdir(docs, { recursive: true });
  await writeFile(join(folder, "feature.json"), JSON.stringify({ slug: "t2", tier: "T2", type: "service" }));
  await writeFile(join(folder, "tickets", "00.md"), '---\nid: "00"\ntitle: First\n---\n');
  await writeFile(join(folder, "tickets", "01.md"), '---\nid: "01"\ntitle: Next\n---\n');
  await writeFile(join(folder, "tickets", "02.md"), '---\nid: "02"\ntitle: Last\nblocked_by: ["01"]\n---\n');
  const direction = "## 1. First epic\n\nOutcome: first.\n\n## 2. Second epic\n\nOutcome: second.\n";
  await writeFile(join(docs, "direction.md"), direction);
  await writeFile(join(folder, "progress.json"), JSON.stringify({ gates: { G0: { state: "approved" }, G2: { state: "approved" } }, tickets: { "00": { status: "done" }, "01": { status: "in_progress" }, "02": { status: "todo" } } }));
  // The epic stays open while another ticket is not done.
  forceCloseTicket(ctx, "t2", "01", "Cancelled");
  assert.equal(existsSync(join(folder, "epics")), false, "it stays open while another ticket is not done");
  assert.equal(nextEpicHint(readFeatureStatus(ctx, "t2")), "");
  // Closing the last open ticket leaves the epic unarchived and suggests /dt-next-epic.
  forceCloseTicket(ctx, "t2", "02", "Dropped");
  assert.equal(existsSync(join(folder, "epics")), false, "forceCloseTicket must not archive the epic");
  assert.equal(existsSync(join(docs, "history.md")), false, "forceCloseTicket must not write docs/history.md");
  assert.equal(readFileSync(join(docs, "direction.md"), "utf8"), direction, "forceCloseTicket must not prune docs/direction.md");
  const saved = JSON.parse(await readFile(join(folder, "progress.json"), "utf8"));
  assert.equal(saved.tickets["02"].status, "done");
  assert.match(nextEpicHint(readFeatureStatus(ctx, "t2")), /next epic: 2 Second epic.*\/dt-next-epic/);
});

const pkg = process.env.PI_PACKAGE_DIR;
test("Pi runtime: /dt-close and /dt-check-merged on the last ticket of a T2 epic suggest /dt-next-epic without archiving", { skip: !pkg }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dt-t2-no-auto-"));
  const prevDtDir = process.env.DT_DIR;
  const dtDir = join(dir, "dt"), repo = join(dir, "repo");
  process.env.DT_DIR = dtDir;
  t.after(async () => {
    if (prevDtDir === undefined) delete process.env.DT_DIR;
    else process.env.DT_DIR = prevDtDir;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(dtDir, { recursive: true });
  await mkdir(join(repo, "docs"), { recursive: true });
  for (const f of ["dt.mjs", "plugins.mjs", "checkout-sessions.mjs"]) {
    await copyFile(join(import.meta.dirname, "..", f), join(dtDir, f));
  }
  const git = (...args) => assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  git("init", "--quiet");
  git("remote", "add", "origin", "https://github.com/org/t2-demo.git");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const direction = "## 1. First epic\n\nOutcome: first.\n\n## 2. Second epic\n\nOutcome: second.\n";
  await writeFile(join(repo, "docs", "direction.md"), direction);
  const featDir = join(dtDir, "features", "org", "t2-demo", "demo");
  await mkdir(join(featDir, "tickets"), { recursive: true });
  await writeFile(join(featDir, "feature.json"), JSON.stringify({ slug: "demo", tier: "T2", type: "service" }));
  await writeFile(join(featDir, "tickets", "00.md"), '---\nid: "00"\ntitle: First\n---\n');
  await writeFile(join(featDir, "tickets", "01.md"), '---\nid: "01"\ntitle: Last\n---\n');
  const require = createRequire(join(pkg, "package.json"));
  const { createJiti } = require("jiti");
  const jiti = createJiti(join(pkg, "package.json"), {
    moduleCache: false,
    alias: {
      "@earendil-works/pi-coding-agent": join(pkg, "dist/index.js"),
      "@earendil-works/pi-tui": join(pkg, "../pi-tui/dist/index.js"),
      "@earendil-works/pi-ai": existsSync(join(pkg, "dist/core/extensions/pi-ai-extension-view.js"))
        ? join(pkg, "dist/core/extensions/pi-ai-extension-view.js")
        : join(pkg, "../pi-ai/dist/compat.js"),
    },
  });
  const approveFactory = await jiti.import(join(import.meta.dirname, "../extensions/dt-approve/index.ts"), { default: true });
  const commands = new Map(), messages = [], entries = [{
    type: "custom", customType: "dt-project",
    data: { slug: "demo", tier: "T2", type: "service", key: "org/t2-demo", base: join(dtDir, "features", "org", "t2-demo") },
  }];
  const ctx = {
    cwd: repo, hasUI: true, isIdle: () => true,
    sessionManager: { getSessionId: () => "s1", getBranch: () => entries },
    ui: { notify() {}, confirm: async () => true },
  };
  const pi = {
    on() {}, events: { on() {}, emit() {} },
    registerMessageRenderer() {},
    registerCommand: (name, def) => commands.set(name, def),
    sendMessage: (m) => messages.push(m),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    exec: async (cmd, args) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") return { code: 0, stdout: JSON.stringify({ state: "MERGED" }), stderr: "" };
      if (cmd === "node" && args[0] === join(dtDir, "dt.mjs")) {
        const r = spawnSync(process.execPath, args, { cwd: repo, env: { ...process.env, DT_DIR: dtDir }, encoding: "utf8" });
        return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  };
  await approveFactory(pi);

  // 1. /dt-close on the last ticket suggests /dt-next-epic and makes no roadmap/archive changes.
  await writeFile(join(featDir, "progress.json"), JSON.stringify({
    gates: { G0: { state: "approved" }, G2: { state: "approved" } },
    tickets: { "00": { status: "done" }, "01": { status: "in_progress" } },
  }));
  await commands.get("dt-close").handler("01 Done manually", ctx);
  assert.match(messages.at(-1).content, /next epic: 2 Second epic.*\/dt-next-epic/);
  assert.equal(existsSync(join(featDir, "epics")), false);
  assert.equal(existsSync(join(repo, "docs", "history.md")), false);
  assert.equal(readFileSync(join(repo, "docs", "direction.md"), "utf8"), direction);

  // 2. /dt-check-merged closing the last ticket suggests /dt-next-epic and makes no roadmap/archive changes.
  await writeFile(join(featDir, "progress.json"), JSON.stringify({
    gates: { G0: { state: "approved" }, G2: { state: "approved" } },
    tickets: { "00": { status: "done" }, "01": { status: "review", prs: [{ number: 42, state: "open" }] } },
  }));
  await commands.get("dt-check-merged").handler("", ctx);
  assert.match(messages.at(-1).content, /\| 01 \| Last \| #42 merged \| \*\*closed\*\* \|/);
  assert.match(messages.at(-1).content, /next epic: 2 Second epic.*\/dt-next-epic/);
  assert.equal(existsSync(join(featDir, "epics")), false);
  assert.equal(existsSync(join(repo, "docs", "history.md")), false);
  assert.equal(readFileSync(join(repo, "docs", "direction.md"), "utf8"), direction);

  // 3. /dt-next-epic actually performs the archive (direction.md -> history.md).
  await commands.get("dt-next-epic").handler("", ctx);
  assert.equal(existsSync(join(featDir, "epics", "1-first-epic", "progress.json")), true);
  assert.match(readFileSync(join(repo, "docs", "history.md"), "utf8"), /## 1\. First epic \(closed/);
  assert.equal(readFileSync(join(repo, "docs", "direction.md"), "utf8").includes("1. First epic"), false);
  assert.equal(readFileSync(join(repo, "docs", "direction.md"), "utf8").includes("2. Second epic"), true);
});

test("next-epic closes the finished epic and reports the next one; open epics refuse", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-next-epic-"));
  const root = await mkdtemp(join(tmpdir(), "dt-next-epic-root-"));
  t.after(async () => { await rm(base, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); });
  const ctx = { featuresBase: base, root, mainRoot: root };
  const folder = join(base, "t2"), docs = join(root, "docs");
  await mkdir(join(folder, "tickets"), { recursive: true });
  await mkdir(docs, { recursive: true });
  await writeFile(join(folder, "feature.json"), JSON.stringify({ slug: "t2", tier: "T2", type: "service" }));
  await writeFile(join(folder, "tickets", "00.md"), '---\nid: "00"\ntitle: First\n---\n');
  await writeFile(join(folder, "tickets", "01.md"), '---\nid: "01"\ntitle: Next\n---\n');
  await writeFile(join(docs, "direction.md"), "## 1. First epic\n\nOutcome: first.\n\n## 2. Second epic\n\nOutcome: second.\n");
  await writeFile(join(folder, "progress.json"), JSON.stringify({ gates: { G2: { state: "approved" } }, tickets: { "00": { status: "done" }, "01": { status: "todo" } } }));
  // An epic with an open ticket refuses to close.
  assert.throws(() => nextEpic(ctx, "t2"), /still has open ticket/);
  assert.equal(existsSync(join(folder, "epics")), false);
  // The confirmation preview shows what would be recorded without touching anything.
  await writeFile(join(folder, "progress.json"), JSON.stringify({ gates: { G2: { state: "approved" } }, tickets: { "00": { status: "done", verification: "Verified first bit" }, "01": { status: "done" } } }));
  await writeFile(join(root, "README.md"), "# t2\n");
  const preview = epicClosePreview(ctx, "t2");
  assert.deepEqual(preview.closed, { n: 1, title: "First epic", history: preview.closed.history, readme: join(root, "README.md") });
  assert.match(preview.closed.history, /## 1\. First epic \(closed/);
  assert.match(preview.closed.history, /- 00 First: Verified first bit/);
  assert.deepEqual(preview.next, { n: 2, title: "Second epic" });
  assert.equal(preview.complete, false);
  assert.equal(existsSync(join(folder, "epics")), false, "preview must not archive");
  assert.equal(readFileSync(join(docs, "direction.md"), "utf8").includes("1. First epic"), true, "preview must not prune");
  // /dt-next-epic on the finished epic archives it, prunes the roadmap and returns the next one.
  const closed = nextEpic(ctx, "t2", { quiet: true });
  assert.deepEqual(closed.closed, { n: 1, title: "First epic" });
  assert.deepEqual(closed.next, { n: 2, title: "Second epic" });
  assert.equal(closed.complete, false);
  assert.equal(existsSync(join(folder, "epics", "1-first-epic", "progress.json")), true);
  assert.equal(readFileSync(join(docs, "direction.md"), "utf8").includes("1. First epic"), false);
  assert.match(JSON.parse(await readFile(join(folder, "epics", "1-first-epic", "progress.json"), "utf8")).tickets["00"].verification, /Verified first bit/);
  // The preview mirrors the archived state: nothing left to record, next epic to build.
  const after = epicClosePreview(ctx, "t2");
  assert.equal(after.closed, null);
  assert.deepEqual(after.next, { n: 2, title: "Second epic" });
  assert.equal(after.complete, false);
  // Running it again on the now-fresh state is a no-op report, never a double archive.
  const again = nextEpic(ctx, "t2", { quiet: true });
  assert.equal(again.closed, null);
  assert.deepEqual(again.next, { n: 2, title: "Second epic" });
  assert.equal(readdirSync(join(folder, "epics")).length, 1);
  // The last epic reports project completion.
  await writeFile(join(docs, "direction.md"), "## 2. Second epic\n\nOutcome: second.\n");
  await writeFile(join(folder, "tickets", "00.md"), '---\nid: "00"\ntitle: Only\n---\n');
  await writeFile(join(folder, "progress.json"), JSON.stringify({ gates: { G2: { state: "approved" } }, tickets: { "00": { status: "done" } } }));
  const last = nextEpic(ctx, "t2", { quiet: true });
  assert.deepEqual(last.closed, { n: 2, title: "Second epic" });
  assert.equal(last.next, null);
  assert.equal(last.complete, true);
  // With the roadmap empty there is nothing to preview or close, same refusal as the close itself.
  assert.throws(() => epicClosePreview(ctx, "t2"), /already complete/);
});
