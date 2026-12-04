import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configuredPluginSpecs, resolvePluginEntry } from "../plugins.mjs";
import { hasConfiguredPlugins, renderPluginPromptContext } from "../extensions/dt-session/state.mjs";
import { laneOptions } from "../extensions/dt-session/lane-picker.mjs";
import { renderTicketProgress } from "../extensions/dt-status/status.mjs";
import * as logic from "../dt.mjs";

const script = path.resolve(import.meta.dirname, "../dt.mjs");

function setupRepo(t, { repoKey = "org/app", config = {}, pluginCode = null, pluginName = "sample" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-plugin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo"), remote = path.join(dir, "remote.git"), state = path.join(dir, "state");
  const env = { ...process.env, DT_DIR: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  delete env.DT_PLUGINS;
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: fs.existsSync(repo) ? repo : dir, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "--bare", "--initial-branch=main", remote);
  git("clone", remote, repo);
  git("commit", "--allow-empty", "-m", "init");
  git("push", "origin", "main");
  git("remote", "set-url", "origin", `https://github.com/${repoKey}.git`);
  git("remote", "set-url", "--push", "origin", remote);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  env.PATH = `${bin}:${env.PATH}`;
  fs.mkdirSync(state, { recursive: true });
  if (pluginCode) {
    const pdir = path.join(state, "plugins", pluginName);
    fs.mkdirSync(path.join(pdir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(pdir, "docs", "AGENTS.md"), "# Sample Plugin Rules\nUse sample conventions.");
    fs.writeFileSync(path.join(pdir, "docs", "dt-lane.md"), "## Sample Lane Rules\nRun sample check.");
    fs.writeFileSync(path.join(pdir, "docs", "service.md"), "# Sample Overlay");
    fs.writeFileSync(path.join(pdir, "plugin.mjs"), pluginCode);
  }
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify(config, null, 2));
  const dt = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo, env, encoding: "utf8" });
  const ok = (...args) => { const r = dt(...args); assert.equal(r.status, 0, `${args}: ${r.stdout}\n${r.stderr}`); return r.stdout; };
  return { dir, repo, remote, state, env, git, dt, ok };
}

test("configuredPluginSpecs respects repo override over global and defaults", () => {
  const config = {
    plugins: ["global-a"],
    repos: {
      "org/custom": { plugins: ["repo-b"] },
      "org/vanilla": { plugins: [] },
    },
  };
  assert.deepEqual(configuredPluginSpecs(config, "org/other"), ["global-a"]);
  assert.deepEqual(configuredPluginSpecs(config, "org/custom"), ["repo-b"]);
  assert.deepEqual(configuredPluginSpecs(config, "org/vanilla"), []);
});

test("resolvePluginEntry resolves only DT_DIR/plugins/<name>/plugin.mjs and rejects paths", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dt-resolve-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const named = path.join(dir, "plugins", "demo", "plugin.mjs");
  fs.mkdirSync(path.dirname(named), { recursive: true });
  fs.writeFileSync(named, "export default { name: 'demo' };");
  assert.equal(resolvePluginEntry("demo", dir), fs.realpathSync(named));
  assert.throws(() => resolvePluginEntry("missing", dir), /not found/);
  assert.throws(() => resolvePluginEntry("/abs/path", dir), /invalid plugin name/);
  assert.throws(() => resolvePluginEntry("../escape", dir), /invalid plugin name/);
});

test("plugin hooks customize workspace, CLI commands, gates, progress, next, PRs and docs", (t) => {
  const pluginCode = `
import fs from "node:fs";
import path from "node:path";
export default {
  name: "sample",
  workspace: {
    usesWorktrees: false,
    allowCheckoutSwitch: true,
    allowWorktreeFlag: false,
    resolveRepo(base, { dtDir }) {
      return { featuresBase: path.join(dtDir, "features", base.key), customFlag: true };
    },
    infoLines(ctx) {
      return ["repo: " + ctx.key, "mode: sample-workspace", "features: " + ctx.featuresBase];
    },
    dirty(ctx, { git }) {
      return git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: ctx.root, raw: true });
    },
    createTicketBranch({ ctx, slug, ticket, branch, api }) {
      api.run("git", ["switch", "-c", branch, "origin/" + ctx.main], { cwd: ctx.root });
      api.run("git", ["push", "-u", "origin", branch], { cwd: ctx.root });
      console.log(api.describe(ctx, slug, ticket, "on " + branch + " (sample)"));
    },
    afterMerge() { console.log("sample afterMerge noop"); },
  },
  commands: {
    hello: {
      usage: "dt.mjs hello <slug>",
      summary: "Sample custom command",
      run(ctx, rest) { console.log("hello " + (rest[0] || "world") + " in " + ctx.key); },
    },
  },
  hooks: {
    statusLabels: { tag: "Sample Tag" },
    progressFlags: ["--tag"],
    progressHelpOptions: [["--tag VALUE", "Set sample tag"]],
    parseProgressUpdate({ id, api }) {
      if (!api.flag("--tag")) return null;
      if (!id) api.fail("--tag needs --ticket ID");
      return { tag: api.opt("--tag") };
    },
    applyProgressUpdate({ entry, parsed }) {
      if (parsed?.tag) entry.tag = parsed.tag;
    },
    validatePlan({ tier, api }) {
      if (tier === "T2" && api.flag("--block-plan")) api.fail("blocked by sample plugin");
    },
    onGateApprove() { return { handled: true }; },
    branchName({ slug, ticket }) { return "sample_" + slug + "_" + ticket.id; },
    formatPr({ ticket, body }) { return { title: "SAMPLE-" + ticket.id + ": " + ticket.title, body: body + "\\nSample footer\\n" }; },
    prCreateArgs() { return ["--draft"]; },
  },
  docs: {
    agents: "docs/AGENTS.md",
    prompts: { "dt-lane": "docs/dt-lane.md" },
    overlays: { service: "docs/service.md" },
  },
};
`;
  const f = setupRepo(t, {
    repoKey: "org/app",
    config: { repos: { "org/app": { plugins: ["sample"] } } },
    pluginCode,
  });

  // CLI help & custom command
  assert.match(f.ok("-h"), /hello\s+Sample custom command/);
  assert.match(f.ok("progress", "-h"), /--tag VALUE/);
  assert.match(f.ok("hello", "demo"), /hello demo in org\/app/);

  // Info includes workspace lines, plugin name, docs and capabilities
  const infoText = f.ok("info");
  assert.match(infoText, /mode: sample-workspace/);
  assert.match(infoText, /plugins: sample/);
  const infoJson = JSON.parse(f.ok("info", "--json"));
  assert.deepEqual(infoJson.plugins, ["sample"]);
  assert.equal(infoJson.workspace.usesWorktrees, false);
  assert.equal(infoJson.workspace.allowCheckoutSwitch, true);
  assert.equal(infoJson.statusLabels.tag, "Sample Tag");
  assert.equal(hasConfiguredPlugins(f.state), true);

  // Prompt context renders AGENTS + command-specific prompt
  const laneContext = renderPluginPromptContext(infoJson, "dt-lane");
  assert.match(laneContext, /Active dev-turbo plugin\(s\): sample/);
  assert.match(laneContext, /Use sample conventions/);
  assert.match(laneContext, /Run sample check/);
  const genericContext = renderPluginPromptContext(infoJson, "dt-review");
  assert.match(genericContext, /Use sample conventions/);
  assert.doesNotMatch(genericContext, /Run sample check/);

  // Plan + gate (GitHub issues suppressed by plugin) + progress custom flag + next custom branch + draft PR
  const featDir = path.join(infoJson.featuresBase, "f");
  fs.mkdirSync(path.join(featDir, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(featDir, "spec.md"), "# Spec\n");
  fs.writeFileSync(path.join(featDir, "tickets", "00.md"), "---\nid: \"00\"\ntitle: Build thing\ntouches: [a]\n---\nbody\n");
  f.ok("gate", "f", "0", "approve", "--tier", "T2", "--type", "service");
  const nextOut = f.ok("next", "f", "--ticket", "00", "--owner", "s1", "--no-fetch");
  assert.match(nextOut, /on sample_f_00 \(sample\)/);
  assert.match(nextOut, /docs\/service\.md/);
  assert.equal(f.git("branch", "--show-current"), "sample_f_00");

  f.ok("progress", "f", "--ticket", "00", "--owner", "s1", "--tag", "v1", "--no-gh");
  const saved = JSON.parse(fs.readFileSync(path.join(featDir, "progress.json"), "utf8"));
  assert.equal(saved.tickets["00"].tag, "v1");
  assert.match(f.dt("progress", "f", "--ticket", "00", "--worktree", "/tmp/x").stderr, /not supported/);

  const bodyFile = path.join(f.dir, "pr.md");
  fs.writeFileSync(bodyFile, "## Description\n- Built thing.\n\n## Testing\nunit tests + staging tests\n");
  const prOut = f.ok("pr", "f", "00", "--owner", "s1", "--body-file", bodyFile, "--dry-run");
  assert.match(prOut, /--title "SAMPLE-00: Build thing"/);
  assert.match(prOut, /--draft/);
  assert.match(prOut, /draft PR:/);

  // Status labels & lane-picker capabilities
  const snapshot = logic.readFeatureStatus(infoJson, "f");
  assert.match(renderTicketProgress(snapshot, "00", infoJson.statusLabels), /\*\*Sample Tag:\*\* v1/);
  const options = laneOptions(
    { ...snapshot, tickets: [...snapshot.tickets, { id: "01", title: "Next", touches: ["b"], blocked_by: [], unsafe_with: [] }], st: { ...snapshot.st, "01": { status: "todo", note: "", blocked: false } } },
    { ...infoJson, branch: "sample_f_00" },
    "s1",
    logic
  );
  assert.equal(options.find((o) => o.id === "01").state, "ready");
});

test("vanilla repos without plugins keep default worktree behavior and zero plugin metadata", (t) => {
  const f = setupRepo(t, { repoKey: "org/vanilla", config: {} });
  assert.equal(hasConfiguredPlugins(f.state), false);
  const infoJson = JSON.parse(f.ok("info", "--json"));
  assert.equal(infoJson.plugins, undefined);
  assert.equal(infoJson.pluginDocs, undefined);
  assert.equal(infoJson.workspace, undefined);
  assert.equal(infoJson.featuresBase, path.join(fs.realpathSync(f.repo), "docs", "features"));
});
