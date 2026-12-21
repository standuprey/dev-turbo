import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../dt.mjs", import.meta.url));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "dt-cli-test-"));
process.on("exit", () => fs.rmSync(sandbox, { recursive: true, force: true }));
const run = (args) => spawnSync(process.execPath, [script, ...args], {
  cwd: sandbox,
  encoding: "utf8",
  // Missing Git/gh and invalid config prove help doesn't invoke workflow operations.
  env: { ...process.env, PATH: "", DT_DIR: sandbox },
});
fs.writeFileSync(path.join(sandbox, "config.json"), "invalid JSON");

const topics = [
  [], ["info"], ["config"], ["config", "set"], ["config", "set", "checks"],
  ["resume"], ["progress"], ["status"], ["next"], ["gate"], ["pr"], ["comment"], ["selftest"],
];
for (const topic of topics) {
  for (const flag of ["-h", "--help"]) {
    test(`${topic.join(" ") || "top-level"} ${flag}`, () => {
      const result = run([...topic, flag]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.ok(result.stdout.startsWith(`Usage: dt.mjs${topic.length ? ` ${topic.join(" ")}` : " <command>"}`));
      assert.match(result.stdout, /-h, --help/);
      if (!topic.length) for (const command of topics.filter((t) => t.length === 1)) assert.ok(result.stdout.includes(command[0]));
    });
  }
}

test("no arguments shows top-level help", () => {
  const result = run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: dt.mjs <command>/);
});

test("help works before the command and after complete workflow arguments", () => {
  for (const args of [["-h", "info"], ["gate", "example", "0", "approve", "--tier", "T2", "--type", "service", "-h"]]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: dt.mjs (info|gate)/);
  }
  assert.deepEqual(fs.readdirSync(sandbox), ["config.json"]);
});

test("unknown commands fail before repository resolution", () => {
  for (const args of [["unknown"], ["unknown", "-h"], ["__proto__", "-h"]]) {
    const result = run(args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unknown command/);
    assert.equal(result.stdout, "");
  }
});

test("gate help advertises the CLI type", () => {
  const result = run(["gate", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--type web\|device\|service\|cli\|mixed/);
});

test("PR help uses the short description and fixed testing format", () => {
  const result = run(["pr", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /five-bullet|5-bullet|5 bullets|pr quick/);
  assert.match(result.stdout, /unit tests \+ staging tests/);
});

test("Gate 0 creates the project and approves its plan at every tier; it rejects unknown types and missing plans", () => {
  const repo = fs.mkdtempSync(path.join(sandbox, "gate-repo-"));
  const state = fs.mkdtempSync(path.join(sandbox, "gate-state-"));
  for (const args of [["init", "--quiet"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]]) {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const gate = (tier, type) => spawnSync(process.execPath, [script, "gate", `example-${tier}`, "0", "approve", "--tier", tier, "--type", type], {
    cwd: repo, encoding: "utf8", env: { ...process.env, DT_DIR: state },
  });
  const featuresBase = JSON.parse(spawnSync(process.execPath, [script, "info", "--json"], { cwd: repo, encoding: "utf8", env: { ...process.env, DT_DIR: state } }).stdout).featuresBase;
  const dir = (tier) => path.join(featuresBase, `example-${tier}`);
  const writeTicket = (tier) => { fs.mkdirSync(path.join(dir(tier), "tickets"), { recursive: true }); fs.writeFileSync(path.join(dir(tier), "tickets", "00-task.md"), '---\nid: "00"\ntitle: Task\n---\n'); };
  for (const tier of ["T0", "T1"]) {
    assert.match(gate(tier, "cli").stderr, /no tickets/);
    writeTicket(tier);
    if (tier === "T1") {
      for (const id of ["01", "02", "03", "04", "05"]) {
        fs.writeFileSync(path.join(dir(tier), "tickets", `${id}-task.md`), `---\nid: "${id}"\ntitle: Task ${id}\n---\n`);
      }
    }
    const result = gate(tier, "cli");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /G0 approve recorded/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir(tier), "progress.json"), "utf8")).gates.G2.state, "approved");
  }
  writeTicket("T2");
  assert.match(gate("T2", "cli").stderr, /docs\/direction\.md/);
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "direction.md"), "## 1. Build the thing (new)\n\nOutcome: it works.\n");
  const result = gate("T2", "cli");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /G0 approve recorded/);
  const feature = JSON.parse(fs.readFileSync(path.join(dir("T2"), "feature.json"), "utf8"));
  assert.equal(feature.type, "cli");
  assert.equal(feature.tier, "T2");
  const progress = JSON.parse(fs.readFileSync(path.join(dir("T2"), "progress.json"), "utf8"));
  assert.equal(progress.gates.G0.state, "approved");
  const invalid = gate("T0", "unknown");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /gate 0 needs/);
});

test("migrate-features moves retired in-repo docs/features into the shared features folder", () => {
  const repo = fs.mkdtempSync(path.join(sandbox, "mig-features-"));
  const state = fs.mkdtempSync(path.join(sandbox, "mig-state-"));
  for (const args of [["init", "--quiet"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]]) {
    assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  }
  const env = { ...process.env, DT_DIR: state };
  const dt = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env });
  const old = path.join(repo, "docs", "features", "legacy");
  fs.mkdirSync(path.join(old, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(old, "feature.json"), JSON.stringify({ slug: "legacy", tier: "T1", type: "web" }));
  fs.writeFileSync(path.join(old, "tickets", "00.md"), '---\nid: "00"\ntitle: Legacy\ntouches: [a]\n---\nbody\n');
  const featuresBase = JSON.parse(dt("info", "--json").stdout).featuresBase;
  assert.equal(fs.existsSync(path.join(featuresBase, "legacy")), false);
  const result = dt("migrate-features");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /migrated legacy/);
  assert.equal(fs.existsSync(path.join(featuresBase, "legacy", "feature.json")), true);
  assert.equal(fs.existsSync(old), false, "the in-repo folder is moved away");
  const again = dt("migrate-features");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /nothing in .* looks like a feature folder/);
});

test("a feature resumes from its folder alone: gates, progress and briefs", () => {
  const repo = fs.mkdtempSync(path.join(sandbox, "resume-repo-"));
  const state = fs.mkdtempSync(path.join(sandbox, "resume-state-"));
  for (const args of [["init", "--quiet"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]]) {
    assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  }
  const key = `${path.basename(sandbox)}/${path.basename(repo)}`;
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ repos: { [key]: { checks: "npm test" } } }));
  const env = { ...process.env, DT_DIR: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const dt = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env });
  const ok = (...args) => { const r = dt(...args); assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`); return r.stdout; };
  const featuresBase = JSON.parse(spawnSync(process.execPath, [script, "info", "--json"], { cwd: repo, encoding: "utf8", env }).stdout).featuresBase;
  const dir = path.join(featuresBase, "f");
  const progress = () => JSON.parse(fs.readFileSync(path.join(dir, "progress.json"), "utf8"));
  const ticket = (id, blocked, touches) => `---\nid: "${id}"\ntitle: Ticket ${id}\nkind: AFK\nblocked_by: [${blocked}]\ntouches: [${touches}]\nverify: web\nunsafe_with: []\n---\nbody\n`;

  fs.mkdirSync(path.join(dir, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.md"), "# spec\n");
  fs.writeFileSync(path.join(dir, "tickets", "00-skeleton.md"), ticket("00", "", "core"));
  fs.writeFileSync(path.join(dir, "tickets", "01-slice.md"), ticket("01", '"00"', "api"));

  assert.match(ok("gate", "f", "0", "approve", "--tier", "T2", "--type", "web"), /G0 approve recorded/);
  ok("gate", "f", "2", "pending", "--note", "new building block");
  const pending = JSON.parse(ok("resume", "f", "--no-gh", "--json"));
  assert.equal(pending.phase, "planning: plan approval pending");
  assert.equal(pending.next, "/dt-approve-plan");
  assert.match(dt("gate", "f", "1", "approve").stderr, /retired/);
  assert.match(ok("gate", "f", "2", "approve"), /G2 approve recorded/);

  const before = fs.readFileSync(path.join(dir, "progress.json"), "utf8");
  assert.match(ok("next", "f", "--ticket", "00", "--owner", "a", "--check-only", "--no-fetch"), /No start warnings\./);
  assert.equal(fs.readFileSync(path.join(dir, "progress.json"), "utf8"), before, "preflight must not save");

  ok("progress", "f", "--ticket", "0", "--status", "review", "--pr", "12", "--no-gh", "--issue", "99", "--todo", "staging check", "--verification", "unit tests at abc123", "--next", "run the staging check");
  const saved = progress().tickets["00"];
  assert.deepEqual([saved.status, saved.prs[0].number, saved.todo[0]], ["review", 12, "staging check"]);
  assert.deepEqual(saved.issues.map((issue) => issue.ref), ["#99"]);
  ok("progress", "f", "--ticket", "00", "--todo", "replaced");
  assert.deepEqual(progress().tickets["00"].todo, ["replaced"], "updates replace, they do not append");
  assert.match(dt("progress", "f", "--next", "x".repeat(401)).stderr, /keep it under 400/);
  assert.match(dt("progress", "f", "--verification", "x").stderr, /need --ticket/);
  assert.match(dt("progress", "f", "--ticket", "07", "--next", "x").stderr, /no ticket 07/);

  const list = JSON.parse(ok("resume", "--json"));
  assert.equal(list[0].slug, "f");
  assert.match(list[0].label, /^f · build · 0\/2 done/);
  const brief = ok("resume", "f", "--no-gh");
  assert.equal(brief.trimEnd().split("\n").length, 2);
  assert.match(brief, /- Gates: Plan ✅/);
  assert.doesNotMatch(brief, /Board:|in flight|PRs:|Next:|Suggested from state/);
  assert.match(ok("resume", "f", "--no-gh", "--prompt"), /never edit progress.json by hand/);

  assert.match(ok("gate", "f", "3", "approve", "--ticket", "00"), /G3 approve ticket 00 recorded/);
  assert.deepEqual([progress().tickets["00"].status, progress().tickets["00"].todo, progress().drift], ["done", undefined, undefined]);
  assert.match(ok("progress", "f", "--ticket", "00"), /"status": "done"/);

  assert.doesNotMatch(ok("resume", "f", "--no-gh"), /Board:|in flight|ready:/);
});

test("T2 epic close archives the epic and reports the next one from the roadmap", () => {
  const repo = fs.mkdtempSync(path.join(sandbox, "epic-repo-"));
  const state = fs.mkdtempSync(path.join(sandbox, "epic-state-"));
  for (const args of [["init", "--quiet"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]]) {
    assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  }
  const key = `${path.basename(sandbox)}/${path.basename(repo)}`;
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ repos: { [key]: { checks: "npm test" } } }));
  const env = { ...process.env, DT_DIR: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const dt = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env });
  const ok = (...args) => { const r = dt(...args); assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`); return r.stdout; };
  const featuresBase = JSON.parse(dt("info", "--json").stdout).featuresBase;
  const dir = path.join(featuresBase, "t2"), docs = path.join(repo, "docs");
  const ticket = (id) => `---\nid: "${id}"\ntitle: Ticket ${id}\nkind: AFK\nblocked_by: []\ntouches: [m]\n---\nbody\n`;
  const saved = (tickets) => JSON.stringify({ gates: { G0: { state: "approved" }, G2: { state: "approved" } }, tickets });
  fs.mkdirSync(path.join(dir, "tickets"), { recursive: true });
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, "direction.md"), "## 1. First epic (new)\n\nOutcome: first.\n\n## 2. Second epic (new)\n\nOutcome: second.\n");
  fs.writeFileSync(path.join(dir, "tickets", "00.md"), ticket("00"));
  ok("gate", "t2", "0", "approve", "--tier", "T2", "--type", "service");
  assert.match(ok("epic", "t2"), /current epic: 1 First epic[\s\S]*remaining: 1 more/);
  // A ticket still in flight blocks the close.
  fs.writeFileSync(path.join(dir, "progress.json"), saved({ "00": { status: "review", prs: [{ number: 1, state: "open" }] } }));
  assert.match(dt("epic", "t2", "close", "--epic", "1 First epic").stderr, /still in flight/);
  // The agent appended history and pruned the built entry before closing.
  fs.writeFileSync(path.join(docs, "history.md"), "## 1. First epic (closed 2026-11-10)\n\nShipped.\n");
  fs.writeFileSync(path.join(docs, "direction.md"), "## 2. Second epic (new)\n\nOutcome: second.\n");
  fs.writeFileSync(path.join(dir, "progress.json"), saved({ "00": { status: "done", prs: [{ number: 1, state: "merged" }] } }));
  const closed = ok("epic", "t2", "close", "--epic", "1 First epic");
  assert.match(closed, /archived epic 1 First epic/);
  assert.match(closed, /next epic: 2 Second epic/);
  assert.equal(fs.existsSync(path.join(dir, "epics", "1-first-epic", "tickets", "00.md")), true);
  assert.equal(fs.existsSync(path.join(dir, "epics", "1-first-epic", "progress.json")), true);
  const progress = JSON.parse(fs.readFileSync(path.join(dir, "progress.json"), "utf8"));
  assert.equal(progress.gates.G2.state, "approved", "the roadmap approval survives epic close");
  assert.match(progress.next, /write the tickets for the next epic: 2 Second epic/);
  // The last epic: project complete when the roadmap is empty.
  fs.writeFileSync(path.join(dir, "tickets", "00.md"), ticket("00"));
  fs.writeFileSync(path.join(docs, "direction.md"), "");
  fs.writeFileSync(path.join(dir, "progress.json"), saved({ "00": { status: "done" } }));
  assert.match(ok("epic", "t2", "close", "--epic", "2 Second epic"), /project complete/);
  assert.equal(fs.existsSync(path.join(dir, "epics", "2-second-epic")), true);
  assert.match(ok("epic", "t2"), /the T2 project is complete/);
});

test("closing the last ticket of a T2 epic does not auto-archive; nextEpic archives it and flags README updates", async () => {
  const { nextEpic } = await import(pathToFileURL(script).href);
  const repo = fs.mkdtempSync(path.join(sandbox, "auto-epic-repo-"));
  const state = fs.mkdtempSync(path.join(sandbox, "auto-epic-state-"));
  for (const args of [["init", "--quiet"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]]) {
    assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  }
  const key = `${path.basename(sandbox)}/${path.basename(repo)}`;
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ repos: { [key]: { checks: "npm test" } } }));
  const env = { ...process.env, DT_DIR: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const dt = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: "utf8", env });
  const ok = (...args) => { const r = dt(...args); assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`); return r.stdout; };
  const featuresBase = JSON.parse(dt("info", "--json").stdout).featuresBase;
  const dir = path.join(featuresBase, "t2"), docs = path.join(repo, "docs");
  const ctx = { featuresBase, root: repo, mainRoot: repo };
  const ticket = (id) => `---\nid: "${id}"\ntitle: Ticket ${id}\nkind: AFK\nblocked_by: []\ntouches: [m]\n---\nbody\n`;
  const gates = { G0: { state: "approved" }, G2: { state: "approved" } };
  fs.mkdirSync(path.join(dir, "tickets"), { recursive: true });
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, "direction.md"), "## 1. First epic (new)\n\nOutcome: first.\n\n## 2. Second epic (new)\n\nOutcome: second.\n");
  fs.writeFileSync(path.join(dir, "tickets", "00.md"), ticket("00"));
  fs.writeFileSync(path.join(dir, "tickets", "01.md"), ticket("01"));
  fs.writeFileSync(path.join(repo, "README.md"), "# Generic repo\n\nNothing here yet.\n");
  ok("gate", "t2", "0", "approve", "--tier", "T2", "--type", "service");
  const state_ = (id) => JSON.stringify({ gates, tickets: { [id]: { status: "review", prs: [{ number: 1, state: "open" }] } } });
  // One ticket still in flight: closing the other ticket must not close the epic.
  fs.writeFileSync(path.join(dir, "progress.json"), JSON.stringify({ gates, tickets: { "00": { status: "done", verification: "unit tests at abc" }, "01": { status: "review", prs: [{ number: 2, state: "open" }] } } }));
  ok("gate", "t2", "3", "approve", "--ticket", "00");
  assert.equal(fs.existsSync(path.join(dir, "epics")), false, "the epic stays open while another ticket is in flight");
  // Closing the last ticket via gate 3 must NOT auto-archive or edit docs/direction.md / docs/history.md.
  ok("gate", "t2", "3", "approve", "--ticket", "01");
  assert.equal(fs.existsSync(path.join(dir, "epics")), false, "gate 3 approve must not auto-archive the epic");
  assert.equal(fs.existsSync(path.join(docs, "history.md")), false, "gate 3 approve must not write docs/history.md");
  assert.equal(fs.readFileSync(path.join(docs, "direction.md"), "utf8").includes("1. First epic"), true, "gate 3 approve must not prune docs/direction.md");
  // Running /dt-next-epic (nextEpic) archives the epic, updates history/direction and flags README.
  nextEpic(ctx, "t2", { quiet: true });
  assert.equal(fs.existsSync(path.join(dir, "epics", "1-first-epic", "progress.json")), true);
  assert.equal(fs.existsSync(path.join(dir, "epics", "1-first-epic", "tickets", "01.md")), true);
  assert.match(fs.readFileSync(path.join(docs, "history.md"), "utf8"), /## 1\. First epic \(closed \d{4}-\d{2}-\d{2}\)/);
  const direction = fs.readFileSync(path.join(docs, "direction.md"), "utf8");
  assert.equal(direction.includes("1. First epic"), false, "the built entry is pruned from the roadmap");
  assert.equal(direction.includes("2. Second epic"), true);
  const next = JSON.parse(fs.readFileSync(path.join(dir, "progress.json"), "utf8"));
  assert.equal(next.gates.G2.state, "approved", "the roadmap approval survives epic close");
  assert.match(next.next, /README\.md with what shipped: 1 First epic/);
  assert.match(next.next, /write the tickets for the next epic: 2 Second epic/);
  // The README already mentions the next epic: gate 3 does not auto-archive; nextEpic records no README step.
  fs.writeFileSync(path.join(repo, "README.md"), "# Generic repo\n\nImplements the Second epic engine.\n");
  fs.writeFileSync(path.join(dir, "tickets", "00.md"), ticket("00"));
  fs.writeFileSync(path.join(dir, "progress.json"), state_("00"));
  ok("gate", "t2", "3", "approve", "--ticket", "00");
  assert.equal(fs.existsSync(path.join(dir, "epics", "2-second-epic")), false, "gate 3 approve must not auto-archive the last epic");
  nextEpic(ctx, "t2", { quiet: true });
  assert.equal(fs.existsSync(path.join(dir, "epics", "2-second-epic")), true);
  assert.match(fs.readFileSync(path.join(docs, "history.md"), "utf8"), /## 2\. Second epic \(closed /);
  const last = JSON.parse(fs.readFileSync(path.join(dir, "progress.json"), "utf8"));
  assert.doesNotMatch(last.next, /README/);
  assert.match(last.next, /all epics done/);
});

test("existing pure-logic selftest still works", () => {
  const result = run(["selftest"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /all good/);
});

test("a T1 ticket runs in the free main checkout like T2, without a spec", () => {
  const dir = fs.mkdtempSync(path.join(sandbox, "t1-"));
  const remote = path.join(dir, "remote.git"), repo = path.join(dir, "repo"), state = path.join(dir, "state");
  const env = { ...process.env, DT_DIR: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args) => { const r = spawnSync("git", args, { cwd: fs.existsSync(repo) ? repo : dir, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git("init", "--bare", "--initial-branch=main", remote);
  git("clone", remote, repo);
  git("commit", "--allow-empty", "-m", "init");
  git("push", "origin", "main");
  fs.mkdirSync(state);
  const dt = (...args) => spawnSync(process.execPath, [script, ...args, "--no-fetch"], { cwd: repo, env, encoding: "utf8" });
  const ok = (...args) => { const r = dt(...args); assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`); return r.stdout; };
  const featuresBase = JSON.parse(ok("info", "--json")).featuresBase;
  const feature = path.join(featuresBase, "fix-copy");
  fs.mkdirSync(path.join(feature, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(feature, "tickets", "00-fix.md"), '---\nid: "00"\ntitle: Fix button copy\ntouches: [ui]\n---\n**Outcome**\nThe button says Save.\n');
  fs.writeFileSync(path.join(feature, "tickets", "01-help.md"), '---\nid: "01"\ntitle: Explain saving\nblocked_by: ["00"]\ntouches: [ui]\n---\n**Outcome**\nA hint explains saving.\n');
  fs.writeFileSync(path.join(feature, "feature.json"), JSON.stringify({ slug: "fix-copy", tier: "T1", type: "web" }));
  fs.writeFileSync(path.join(feature, "progress.json"), JSON.stringify({ gates: { G0: { state: "approved" }, G2: { state: "approved" } } }));
  const started = ok("next", "fix-copy", "--owner", "a");
  assert.match(started, /current checkout/);
  assert.match(started, /no worktree created/);
  assert.equal(git("branch", "--show-current"), "ticket/fix-copy-00");
  assert.equal(fs.existsSync(path.join(dir, "repo.lane-00")), false);
  const saved = JSON.parse(fs.readFileSync(path.join(feature, "progress.json"), "utf8")).tickets["00"];
  assert.deepEqual([saved.branch, saved.status, fs.realpathSync(saved.worktree), saved.claim.checkout], ["ticket/fix-copy-00", "in_progress", fs.realpathSync(repo), fs.realpathSync(repo)]);
  const body = path.join(dir, "pr.md"); fs.writeFileSync(body, "## Description\n- Fix copy.\n\n## Testing\nunit tests + staging tests\n");
  const pr = spawnSync(process.execPath, [script, "pr", "fix-copy", "00", "--owner", "a", "--body-file", body, "--dry-run"], { cwd: repo, env, encoding: "utf8" });
  assert.equal(pr.status, 0, pr.stderr);
  assert.match(pr.stdout, /--title "fix-copy 00: Fix button copy"/);
});

test("a main checkout parked on a merged ticket branch starts the next ticket in place", () => {
  const dir = fs.mkdtempSync(path.join(sandbox, "merged-"));
  const remote = path.join(dir, "remote.git"), repo = path.join(dir, "repo"), state = path.join(dir, "state");
  const env = { ...process.env, DT_DIR: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args) => { const r = spawnSync("git", args, { cwd: fs.existsSync(repo) ? repo : dir, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git("init", "--bare", "--initial-branch=main", remote);
  git("clone", remote, repo);
  git("commit", "--allow-empty", "-m", "init");
  git("push", "origin", "main");
  fs.mkdirSync(state);
  const dt = (...args) => spawnSync(process.execPath, [script, ...args, "--no-fetch"], { cwd: repo, env, encoding: "utf8" });
  const ok = (...args) => { const r = dt(...args); assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`); return r.stdout; };
  const featuresBase = JSON.parse(ok("info", "--json")).featuresBase;
  const feature = path.join(featuresBase, "merged-feature");
  fs.mkdirSync(path.join(feature, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(feature, "tickets", "00-core.md"), '---\nid: "00"\ntitle: Core\ntouches: [daemon]\n---\nbody\n');
  fs.writeFileSync(path.join(feature, "tickets", "01-cli.md"), '---\nid: "01"\ntitle: CLI\nblocked_by: ["00"]\ntouches: [cli]\n---\nbody\n');
  fs.writeFileSync(path.join(feature, "feature.json"), JSON.stringify({ slug: "merged-feature", tier: "T1", type: "cli" }));
  fs.writeFileSync(path.join(feature, "progress.json"), JSON.stringify({ gates: { G0: { state: "approved" }, G2: { state: "approved" } } }));
  assert.match(ok("next", "merged-feature", "--ticket", "00", "--owner", "a"), /current checkout/);
  assert.equal(git("branch", "--show-current"), "ticket/merged-feature-00");
  // Ticket 00 is closed and its branch merged into main; the main checkout stays parked on it.
  ok("progress", "merged-feature", "--ticket", "00", "--owner", "a", "--release-claim", "--status", "done");
  fs.writeFileSync(path.join(repo, "impl.txt"), "done");
  git("add", "impl.txt");
  git("commit", "-m", "implement 00");
  git("push", "origin", "ticket/merged-feature-00");
  git("switch", "main");
  git("merge", "--no-ff", "ticket/merged-feature-00", "-m", "Merge pull request #1");
  git("push", "origin", "main");
  git("switch", "ticket/merged-feature-00");
  const next = ok("next", "merged-feature", "--ticket", "01", "--owner", "b");
  assert.match(next, /current checkout/);
  assert.match(next, /no worktree created/);
  assert.equal(git("branch", "--show-current"), "ticket/merged-feature-01");
  assert.equal(fs.existsSync(path.join(dir, "repo.lane-01")), false);
  const saved = JSON.parse(fs.readFileSync(path.join(feature, "progress.json"), "utf8")).tickets["01"];
  assert.deepEqual([saved.branch, saved.status, saved.worktree], ["ticket/merged-feature-01", "in_progress", fs.realpathSync(repo)]);
});

test("a T0 ticket stays on the current branch and leaves uncommitted work alone", () => {
  const dir = fs.mkdtempSync(path.join(sandbox, "local-"));
  const remote = path.join(dir, "remote.git"), repo = path.join(dir, "repo"), state = path.join(dir, "state");
  const env = { ...process.env, DT_DIR: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args) => { const r = spawnSync("git", args, { cwd: fs.existsSync(repo) ? repo : dir, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git("init", "--bare", "--initial-branch=main", remote);
  git("clone", remote, repo);
  git("commit", "--allow-empty", "-m", "init");
  git("push", "origin", "main");
  git("switch", "-c", "my-work");
  fs.mkdirSync(state);
  const dt = (...args) => spawnSync(process.execPath, [script, ...args, "--no-fetch"], { cwd: repo, env, encoding: "utf8" });
  const ok = (...args) => { const r = dt(...args); assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`); return r.stdout; };
  const featuresBase = JSON.parse(ok("info", "--json")).featuresBase;
  const feature = path.join(featuresBase, "fix-typo");
  fs.mkdirSync(path.join(feature, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(feature, "tickets", "00-fix.md"), '---\nid: "00"\ntitle: Fix typo\ntouches: [ui]\n---\n**Outcome**\nThe label is spelled right.\n');
  ok("gate", "fix-typo", "0", "approve", "--tier", "T0", "--type", "web");
  const head = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "edit.txt"), "uncommitted");
  assert.match(ok("next", "fix-typo", "--ticket", "00", "--owner", "a"), /on the current branch my-work/);
  const saved = () => JSON.parse(fs.readFileSync(path.join(feature, "progress.json"), "utf8")).tickets["00"];
  assert.deepEqual([saved().branch, saved().worktree, saved().status, saved().claim.owner], [undefined, undefined, "in_progress", "a"]);
  ok("progress", "fix-typo", "--ticket", "00", "--owner", "a", "--release-claim", "--next", "finish the fix");
  assert.match(ok("next", "fix-typo", "--ticket", "00", "--owner", "b"), /resume: already on my-work/);
  assert.equal(saved().claim.owner, "b");
  assert.equal(git("branch", "--show-current"), "my-work");
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("branch", "--list", "quick/*"), "");
  assert.equal(git("ls-remote", "--heads", "origin", "my-work"), "");
  assert.equal(fs.readFileSync(path.join(repo, "edit.txt"), "utf8"), "uncommitted");
});
