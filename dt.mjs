#!/usr/bin/env node
// dt.mjs - the one script behind the /dt-* prompts. Zero dependencies; Node 18+.
//
//   dt.mjs -h | <command> -h                            show help (also --help)
//   dt.mjs info [--json]                                   repo key, main branch, features dir, checks
//   dt.mjs config set checks "<cmd>"                        remember the checks command for this repo
//   dt.mjs resume [<slug>] [--json] [--prompt] [--no-gh]    list features, or a short brief of one (refreshes PRs)
//   dt.mjs progress <slug> [--ticket ID] [updates]          show or update progress.json (current state only)
//   dt.mjs migrate-features [<slug> ...]                     move retired in-repo docs/features into the shared features folder
//   dt.mjs status <slug> [--no-gh]                          kanban + DAG + unsafe pairs
//   dt.mjs next <slug> --owner ID [--ticket ID] [--force] [--dry-run]            pick a ready ticket; T1/T2 get the current checkout when free (on <main> or a merged branch), else a worktree; T0 stays on the current branch
//   dt.mjs gate <slug> <0|2|3> approve|change|pending [--note "..."] [--ticket ID] [--tier T2 --type service] [--dry-run]
//   dt.mjs epic <slug> [--json]                            show the current epic and the roadmap (T2)
//   dt.mjs epic <slug> close --epic "<n> <title>"          archive the closed epic; report the next one (T2)
//   dt.mjs pr <slug> <ID> --body-file FILE [--dry-run]
//   dt.mjs comment --body-file FILE [--branch B] [--dry-run]
//   dt.mjs selftest
//
// The feature folder is the only memory between sessions:
//   feature.json   identity: tier, type
//   tickets/       the current epic's outcome, scope and dependencies (frontmatter)
//   progress.json  current state only, written by this script: gates, next step, blockers, and per ticket
//                  status, todo, verification, PRs and issues. Old states live in git history, not in the file.
//   epics.json     T2 collections only: the manifest mapping every epic to its own T1 project slug
//                  ({epics: [{n, title, slug, state}]}, state pending|current|closed)
//   epics/         archived closed epics (tickets + progress snapshot; for collections the whole T1 project)
// Features live outside the repository at <features dir>/<slug>/ (dt.mjs info shows it), shared by every checkout and lane.
// T2 projects keep their roadmap in the repository: docs/direction.md lists future epics in build order and
// docs/history.md records closed epics (decision trace, not a changelog). The current epic is the first entry
// of docs/direction.md; its tickets and progress live in the external feature folder above. A T2 *collection*
// instead keeps one T1 project per epic (features/<repo>/<epic-slug>/), linked by epics.json: approving the
// T2 creates the current epic's T1 project, next/status delegate to it, and closing it archives the project
// and promotes the next pending epic (which gets its own plan approval).
//
// env: DT_DIR (default ~/.pi/agent/dt)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { otherCheckoutSessions } from "./checkout-sessions.mjs";
import {
  attachPlugins, collectHookArray, collectHookObject, configuredPluginSpecs,
  getPluginCommands, getPlugins, getWorkspace, loadPluginsForRepo, loadPluginsForSpecs,
  resolvePluginDocs, runHookAll, runHookFirst,
} from "./plugins.mjs";

const HOME = os.homedir();
const DT_DIR = process.env.DT_DIR || path.join(HOME, ".pi", "agent", "dt");
const CONFIG_PATH = path.join(DT_DIR, "config.json");
const STATUSES = ["todo", "in_progress", "review", "done"];
const MAX_TEXT = 400;   // per progress string: details belong in the PR, the spec or the ticket
const MAX_ITEMS = 12;   // per progress list

class Fail extends Error {}
const fail = (msg) => { throw new Fail(msg); };
const flag = (name) => process.argv.includes(name);
const opt = (name, def) => { const i = process.argv.indexOf(name); return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def; };
const opts = (name) => { const a = process.argv, out = []; for (let i = 0; i < a.length - 1; i++) if (a[i] === name) out.push(a[i + 1]); return out; };
const expand = (p) => path.resolve(p.replace(/^~(?=$|\/)/, HOME));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const now = () => new Date().toISOString().slice(0, 16) + "Z";
let DRY = false;

// ---------- shell ----------
function sh(cmd, args, o = {}) {
  try {
    const output = execFileSync(cmd, args, { encoding: "utf8", cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"] });
    return o.raw ? output : output.trim();
  } catch (e) {
    if (o.soft) return null;
    const err = (e.stderr || e.message || "").toString().trim().split("\n").slice(-2).join(" ");
    throw new Fail(`${cmd} ${args.join(" ")}: ${err}`);
  }
}
const git = (args, o) => sh("git", args, o);
function run(cmd, args, o = {}) {
  if (DRY) { console.log(`  (dry-run) ${cmd} ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`); return ""; }
  return sh(cmd, args, o);
}

// ---------- config and repo context ----------
export function repoKeyFromUrl(url) {
  const u = url.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  let m = u.match(/^[\w.+-]+@[^:/]+:(.+)$/);        // git@host-alias:org/repo
  if (m) return m[1];
  m = u.match(/^[a-z+]+:\/\/[^/]+\/(.+)$/i);        // ssh://git@host/org/repo, https://host/org/repo
  if (m) return m[1];
  return u.split("/").filter(Boolean).slice(-2).join("/");   // local path or unknown form: last two segments
}


function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return { repos: {}, defaults: {} };
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")); } catch (e) { fail(`cannot parse ${CONFIG_PATH}: ${e.message}`); }
}
function saveConfig(c) { fs.mkdirSync(DT_DIR, { recursive: true }); fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2) + "\n"); }

function mainBranch(root) {
  const head = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: root, soft: true });
  if (head) return head.replace(/^origin\//, "");
  for (const b of ["main", "master"]) if (git(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${b}`], { cwd: root, soft: true }) !== null) return b;
  fail("cannot determine the main branch: run `git remote set-head origin -a`");
}

export function resolveRepo(cwd = process.cwd(), config = loadConfig(), plugins = []) {
  const root = git(["rev-parse", "--show-toplevel"], { cwd, soft: true });
  if (!root) fail("not inside a git repository");
  const url = git(["remote", "get-url", "origin"], { cwd: root, soft: true }) || root;
  const key = repoKeyFromUrl(url);
  const entry = config.repos?.[key] || {};
  const defaults = config.defaults || {};
  const base = {
    key, root,
    main: mainBranch(root),
    branch: git(["branch", "--show-current"], { cwd: root, soft: true }) || "",
    checks: entry.checks || defaults.checks || "",
  };
  const workspace = getWorkspace(plugins);
  let ctx;
  if (workspace?.resolveRepo) {
    const extra = workspace.resolveRepo(base, { entry, defaults, dtDir: DT_DIR, git, expand, fail });
    ctx = { ...base, ...extra };
  } else {
    const gitDir = path.resolve(root, git(["rev-parse", "--git-dir"], { cwd: root }));
    const common = path.resolve(root, git(["rev-parse", "--git-common-dir"], { cwd: root }));
    const isWorktree = gitDir !== common;
    const mainRoot = isWorktree ? path.dirname(common) : root;
    ctx = {
      ...base, mainRoot, isWorktree,
      // Outside the repository, so every checkout and ticket worktree shares one features folder.
      featuresBase: path.join(DT_DIR, "features", key),
    };
  }
  if (plugins.length) {
    ctx.plugins = plugins.map((p) => p.name);
    const docs = resolvePluginDocs(plugins);
    if (docs) ctx.pluginDocs = docs;
    const statusLabels = collectHookObject(plugins, "statusLabels", { ctx });
    if (Object.keys(statusLabels).length) ctx.statusLabels = statusLabels;
    if (workspace) {
      ctx.workspace = {
        usesWorktrees: workspace.usesWorktrees !== false,
        allowCheckoutSwitch: Boolean(workspace.allowCheckoutSwitch),
      };
    }
    attachPlugins(ctx, plugins);
  }
  return ctx;
}

export async function resolveRepoAsync(cwd = process.cwd(), config = loadConfig(), dtDir = process.env.DT_DIR || DT_DIR) {
  const root = git(["rev-parse", "--show-toplevel"], { cwd, soft: true });
  if (!root) fail("not inside a git repository");
  const url = git(["remote", "get-url", "origin"], { cwd: root, soft: true }) || root;
  const key = repoKeyFromUrl(url);
  const plugins = await loadPluginsForRepo(key, config, dtDir);
  return resolveRepo(cwd, config, plugins);
}

function pluginApi() {
  return {
    DT_DIR, MAX_TEXT, MAX_ITEMS,
    fail, flag, opt, opts, expand, now, pad,
    git, sh, run,
    P, mustFeature, readJson, writeJson, withLock,
    loadTickets, findTicket, loadProgress, updateProgress,
    ticketOf, upsert, assertClaim, checkText, describe, ticketState,
    notifyFeaturesWrite,
    dry: () => DRY,
  };
}

function notifyFeaturesWrite(ctx, slug, message) {
  const workspace = getWorkspace(getPlugins(ctx));
  workspace?.onFeaturesWrite?.(ctx, slug, message, pluginApi());
}

export function validatePlanProposal(ctx, params) {
  const plugins = getPlugins(ctx);
  const api = pluginApi();
  const extra = {};
  for (const res of runHookAll(plugins, "validatePlan", { ctx, slug: params.slug, tier: params.tier, type: params.type, params, api })) {
    if (res && typeof res === "object") Object.assign(extra, res);
  }
  return extra;
}

export function validatePlanScope(ctx, scope) {
  const plugins = getPlugins(ctx);
  runHookAll(plugins, "validateScope", { ctx, scope, api: pluginApi() });
}

export function formatApprovalExtra(ctx, scope) {
  const plugins = getPlugins(ctx);
  return runHookAll(plugins, "formatApprovalExtra", { ctx, scope, api: pluginApi() }).filter(Boolean).join("");
}

export function nextCheckArgs(ctx, project, snapshot, id) {
  const plugins = getPlugins(ctx);
  return collectHookArray(plugins, "nextCheckArgs", { ctx, project, snapshot, id, api: pluginApi() });
}

export function getStackPrompt(ctx, slug, candidate) {
  const plugins = getPlugins(ctx);
  return runHookFirst(plugins, "stackPrompt", { ctx, slug, candidate, api: pluginApi() });
}

const P = (ctx, slug) => {
  if (!/^[\w][\w.-]*$/.test(slug || "") || slug.includes("..")) fail(`invalid feature slug ${JSON.stringify(slug)}`);
  const dir = path.join(ctx.featuresBase, slug);
  // T2 roadmaps live in the repository's docs/ (the main checkout), so planning edits are committed like any code.
  const docs = ctx.mainRoot || ctx.root
    ? path.join(ctx.mainRoot || ctx.root, "docs")
    : path.join(dir, ".nodocs"); // partial test contexts without a repository resolve to a path that never exists
  return { dir, spec: path.join(dir, "spec.md"), tickets: path.join(dir, "tickets"), feature: path.join(dir, "feature.json"),
    progress: path.join(dir, "progress.json"), epics: path.join(dir, "epics.json"), direction: path.join(docs, "direction.md"), history: path.join(docs, "history.md") };
};

// Reads the first unbuilt epic from the in-repo roadmap, carma-style `## <n>. <title>` sections in
// build order. The current epic is the first entry; nothing else is tracked per epic.
function epicInfo(p) {
  if (!fs.existsSync(p.direction)) return null;
  let text;
  try { text = fs.readFileSync(p.direction, "utf8"); } catch { return null; }
  const entries = [...text.matchAll(/^##\s+(\d+)\.\s+(.+)$/gm)].map((m) => ({ n: +m[1], title: m[2].trim() }));
  const current = entries[0];
  return current ? { n: current.n, title: current.title, remaining: entries.length, next: entries[1] ? { n: entries[1].n, title: entries[1].title } : null } : { remaining: 0 };
}

// ---------- T2 collections: one T1 project per epic ----------
// A T2 can be a *collection*: every epic is its own T1 project (features/<repo>/<epic-slug>/ with its
// own feature.json, tickets/ and progress.json) linked back by `epics.json` in the T2 folder. The
// in-repo roadmap keeps the build order; the manifest maps each roadmap entry to the child project
// slug and lifecycle state (pending | current | closed), so the tool itself knows the epics are T1
// projects. A T2 without epics.json is the legacy inline layout (the current epic's tickets in the
// T2 folder).
const readEpics = (p) => {
  const base = readJson(p.epics);
  const epics = (Array.isArray(base?.epics) ? base.epics : []).map((e) => ({
    n: +e.n, title: String(e.title || ""), slug: String(e.slug || ""),
    state: ["pending", "current", "closed"].includes(e.state) ? e.state : "pending",
  })).filter((e) => Number.isFinite(e.n) && e.title && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(e.slug));
  return { version: Math.max(1, base?.version || 1), epics };
};
const writeEpics = (p, col) => writeJson(p.epics, col);
// The manifest of a T2 collection (null when the T2 is legacy inline, or not a T2 at all).
export function epicCollection(ctx, slug, { p, tier } = {}) {
  const pp = p || P(ctx, slug);
  const isT2 = tier ? tier === "T2" : readJson(pp.feature).tier === "T2";
  if (!isT2 || !fs.existsSync(pp.epics)) return null;
  const col = readEpics(pp);
  if (!col.epics.length) return null;
  const current = col.epics.find((e) => e.state === "current") || null;
  return { p: pp, ...col, current, pending: col.epics.filter((e) => e.state === "pending"), closed: col.epics.filter((e) => e.state === "closed") };
}
// A pending epic approved/started out of turn becomes its collection's current epic, but only when
// it is the next in build order and nothing else is current. Returns true when promoted.
export function promotePendingEpic(ctx, slug) {
  const owned = collectionForEpic(ctx, slug);
  if (!owned || owned.epic.state !== "pending" || DRY) return false;
  const up = P(ctx, owned.umbrella);
  const col = readEpics(up);
  if (col.epics.some((e) => e.state === "current")) return false;
  const entry = col.epics.find((e) => e.slug === slug);
  const first = col.epics.find((e) => e.state === "pending");
  if (!entry || !first || first.slug !== slug) return false;
  entry.state = "current";
  writeEpics(up, col);
  return true;
}
// Reverse lookup: which T2 collection owns a child epic project (and the epic's manifest entry).
export function collectionForEpic(ctx, slug) {
  const base = ctx.featuresBase;
  if (!fs.existsSync(base)) return null;
  for (const dir of fs.readdirSync(base)) {
    const p = P(ctx, dir);
    if (readJson(p.feature).tier !== "T2" || !fs.existsSync(p.epics)) continue;
    const epic = readEpics(p).epics.find((e) => e.slug === slug);
    if (epic) return { umbrella: dir, epic };
  }
  return null;
}
// Resolves which T2 project a command should act on without requiring an explicit selection:
// a T2 slug stays itself, a child epic resolves to its collection umbrella, and an empty or
// unrelated selection falls back to the repository's only T2 project.
export function resolveT2Project(ctx, slug = "") {
  if (slug) {
    const p = P(ctx, slug);
    if (readJson(p.feature).tier === "T2") return slug;
    const owned = collectionForEpic(ctx, slug);
    if (owned) return owned.umbrella;
  }
  if (!fs.existsSync(ctx.featuresBase)) fail("no T2 project found (run /dt-start and choose T2)");
  const t2 = fs.readdirSync(ctx.featuresBase).filter((dir) => {
    const p = P(ctx, dir);
    return fs.existsSync(p.feature) && readJson(p.feature).tier === "T2";
  });
  if (t2.length === 1) return t2[0];
  if (!t2.length) fail("no T2 project found (run /dt-start and choose T2)");
  fail(`multiple T2 projects (${t2.join(", ")}): select one with /dt-resume`);
}
function mustFeature(ctx, slug) {
  const p = P(ctx, slug);
  if (!fs.existsSync(p.feature)) fail(`no feature ${slug} in ${ctx.featuresBase} (run /dt-start, then /dt-approve-plan)`);
  return p;
}
function readJson(f, def = {}) {
  if (!fs.existsSync(f)) return def;
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { fail(`cannot parse ${f}: ${e.message}`); }
}
function writeJson(f, v) {
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n");
  fs.renameSync(tmp, f);
}

// ---------- frontmatter (the YAML block between --- lines; flat keys, scalars and [a, b] lists) ----------
const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const unquote = (s) => s.trim().replace(/^["']|["']$/g, "");
function parseScalar(v) {
  if (v.startsWith("[")) return v.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
  return unquote(v);
}
export function parseFrontmatter(text) {
  const m = text.match(FM_RE);
  if (!m) return { data: {}, body: text };
  const data = {};
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.replace(/\s+#\s.*$/, "");     // strip "  # comment" but keep "#12"
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) data[kv[1]] = parseScalar(kv[2].trim());
  }
  return { data, body: text.slice(m[0].length) };
}

// ---------- tickets ----------
const pad = (x) => String(x).padStart(2, "0");
function loadTickets(ctx, slug) {
  const p = P(ctx, slug);
  if (!fs.existsSync(p.tickets)) return [];
  return fs.readdirSync(p.tickets).filter((f) => f.endsWith(".md")).sort().map((f) => {
    const file = path.join(p.tickets, f);
    const { data, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
    const list = (k) => (Array.isArray(data[k]) ? data[k] : data[k] ? [data[k]] : []);
    const outcome = (body.match(/^##\s+Outcome\s*\n+([\s\S]*?)(?=\n##\s|$)/m)?.[1] || "").trim();
    return { id: pad(data.id || f.slice(0, 2)), file, title: data.title || f.replace(/\.md$/, ""), kind: data.kind || "AFK",
      blocked_by: list("blocked_by").map(pad), touches: list("touches"), unsafe_with: list("unsafe_with").map(pad),
      verify: data.verify || "", outcome };
  });
}
const findTicket = (tickets, id) => tickets.find((t) => t.id === pad(id)) || fail(`no ticket ${pad(id)}`);

// ---------- progress.json: current state only ----------
const ticketDefaults = () => ({ claim: null, status: "todo", next: "", blockers: [], todo: [], verification: "", branch: "", prs: [], issues: [], updated: "" });
export function emptyProgress() {
  return { version: 1, updated: "", next: "", blockers: [], todo: [], gates: {}, issues: [], tickets: {} };
}
export function migrateTicketLocations(raw = {}, ctx = null) {
  const workspace = ctx ? getWorkspace(getPlugins(ctx)) : null;
  const dropOnly = workspace?.migrateTicket || ctx?.workspace?.usesWorktrees === false;
  return { ...raw, tickets: Object.fromEntries(Object.entries(raw.tickets || {}).map(([id, t]) => {
    if (typeof workspace?.migrateTicket === "function") return [id, workspace.migrateTicket(t)];
    const { lane, ...saved } = t;
    if (!dropOnly && !saved.worktree && typeof lane === "string" && path.isAbsolute(lane)) saved.worktree = lane;
    return [id, saved];
  })) };
}
export function normalizeProgress(raw = {}, ctx = null) {
  raw = migrateTicketLocations(raw, ctx);
  const { drift, ...rest } = raw;   // the retired drift counter is dropped on the next save
  const prog = { ...emptyProgress(), ...rest, gates: { ...(raw.gates || {}) } };
  for (const k of ["blockers", "todo", "issues"]) if (!Array.isArray(prog[k])) prog[k] = [];
  prog.tickets = Object.fromEntries(Object.entries(raw.tickets || {}).map(([id, t]) => [pad(id), { ...ticketDefaults(), ...t }]));
  return prog;
}
const isEmpty = (v) => v === "" || v == null || (Array.isArray(v) && !v.length);
export function compactProgress(prog) {
  const tickets = {};
  for (const id of Object.keys(prog.tickets).sort()) {
    const t = Object.fromEntries(Object.entries(prog.tickets[id]).filter(([, v]) => !isEmpty(v)));
    if (Object.keys(t).some((k) => k !== "updated" && !(k === "status" && t.status === "todo"))) tickets[id] = t;
  }
  const out = { version: 1, updated: prog.updated, next: prog.next, blockers: prog.blockers, todo: prog.todo, gates: prog.gates, issues: prog.issues, tickets };
  return Object.fromEntries(Object.entries(out).filter(([k, v]) => ["version", "updated", "gates", "tickets"].includes(k) || !isEmpty(v)));
}
export const ticketOf = (prog, id) => (prog.tickets[pad(id)] ||= ticketDefaults());

const loadProgress = (ctx, slug) => normalizeProgress(readJson(P(ctx, slug).progress), ctx);

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withLock(file, fn) {
  const lock = `${file}.lock`;   // a directory: atomic to create, and never committed by git
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) { fs.rmSync(lock, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > deadline) fail(`${lock} is held by another dt.mjs; remove it if none is running`);
      sleep(50);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

// the only writer of progress.json: read, change, write atomically under a lock (two lanes share the file)
function updateProgress(ctx, slug, mutate, { touch = true } = {}) {
  const p = mustFeature(ctx, slug);
  if (DRY) { const prog = loadProgress(ctx, slug); mutate(prog); return prog; }
  return withLock(p.progress, () => {
    const prog = loadProgress(ctx, slug);
    if (mutate(prog) === false) return prog;
    if (touch) prog.updated = now();
    writeJson(p.progress, compactProgress(prog));
    return prog;
  });
}

/** Closes any existing ticket, started or not, without merge checks or deleting checkout or remote records. */
export function forceCloseTicket(ctx, slug, id, reason) {
  if (typeof reason !== "string" || !reason.trim()) fail("/dt-close needs a reason");
  reason = checkText("reason", reason.trim());
  const ticket = findTicket(loadTickets(ctx, slug), id);
  const prog = updateProgress(ctx, slug, (prog) => {
    const saved = ticketOf(prog, ticket.id);
    if (saved.status === "done") fail(`ticket ${ticket.id} is already closed`);
    const at = now();
    Object.assign(saved, { status: "done", claim: null, next: "", updated: at,
      acceptance: { state: "approved", forced: true, at, note: reason } });
    prog.next = "";
  });
  notifyFeaturesWrite(ctx, slug, `dt: close ${slug} ticket ${ticket.id}`);
  // The last closed ticket of the current epic closes the epic automatically, exactly like gate 3 approval.
  // Quiet: /dt-close reports the finished epic through the extension message, not CLI output.
  maybeCloseEpic(ctx, slug, readJson(P(ctx, slug).feature).tier || "T2", prog, true);
  return prog;
}

/** Removes saved feature files only; repository checkouts, branches and remote records are untouched. */
export function deleteFeature(ctx, slug) {
  const p = mustFeature(ctx, slug);
  if (!fs.lstatSync(p.dir).isDirectory() || fs.lstatSync(p.dir).isSymbolicLink()) fail("Feature folder must be a real directory, not a symlink.");
  return withLock(p.progress, () => {
    const prog = loadProgress(ctx, slug);
    if (Object.values(prog.tickets).some((t) => t.claim)) fail("Cannot delete a feature with claimed tickets. Release its claims first.");
    fs.rmSync(p.dir, { recursive: true });
  });
}

function cmdMigrateProgress(ctx, slug) {
  const p = mustFeature(ctx, slug);
  withLock(p.progress, () => {
    const raw = readJson(p.progress);
    const migrated = migrateTicketLocations(raw, ctx);
    if (JSON.stringify(raw) === JSON.stringify(migrated)) { console.log(`already migrated: ${p.progress}`); return; }
    if (!DRY) writeJson(p.progress, migrated);
    console.log(`${DRY ? "would migrate" : "migrated"}: ${p.progress}`);
  });
  notifyFeaturesWrite(ctx, slug, `dt: migrate-progress ${slug}`);
}

// One-time move of the retired in-repo docs/features into the shared features folder. Only
// real feature folders move (feature.json present); every other file stays where it is.
function cmdMigrateFeatures(ctx, slugs) {
  const oldBase = path.join(ctx.root, "docs", "features");
  const wanted = slugs?.length ? [...new Set(slugs)] : null;
  if (wanted) for (const s of wanted) if (!/^[\w][\w.-]*$/.test(s) || s.includes("..")) fail(`invalid feature slug ${JSON.stringify(s)}`);
  if (!fs.existsSync(oldBase)) return console.log(`no in-repo features to migrate: ${oldBase}`);
  const found = fs.readdirSync(oldBase).sort().filter((s) => fs.existsSync(path.join(oldBase, s, "feature.json")));
  const picks = wanted ? wanted.map((s) => { if (!found.includes(s)) fail(`no feature ${s} in ${oldBase}`); return s; }) : found;
  if (!picks.length) return console.log(`nothing in ${oldBase} looks like a feature folder`);
  fs.mkdirSync(ctx.featuresBase, { recursive: true });
  for (const s of picks) {
    const from = path.join(oldBase, s), to = path.join(ctx.featuresBase, s);
    if (fs.existsSync(to)) { console.log(`already in ${ctx.featuresBase}: ${s}`); continue; }
    if (DRY) { console.log(`(dry-run) would move ${from} -> ${to}`); continue; }
    fs.renameSync(from, to);
    console.log(`migrated ${s}: ${from} -> ${to}`);
  }
  if (!DRY) console.log("moved folders are now deletions in git: commit the docs/features removals when ready");
}

// ---------- refs: PRs and issue links ----------
export function parsePrRef(s) {
  const m = String(s).trim().match(/^(?:#?(\d+)|https?:\/\/\S+\/pull\/(\d+)\/?)$/);
  if (!m) fail(`not a PR number or URL: ${s}`);
  return { number: +(m[1] || m[2]), ...(m[2] ? { url: String(s).trim().replace(/\/$/, "") } : {}) };
}
export function parseIssue(s) {
  s = String(s).trim();
  const kv = s.match(/^([^=\s]+)=(https?:\/\/\S+)$/);
  if (kv) return { ref: kv[1], url: kv[2] };
  if (/^https?:\/\//.test(s)) {
    const gh = s.match(/\/issues\/(\d+)\/?$/);
    return { ref: gh ? `#${gh[1]}` : s.replace(/\/+$/, "").split("/").pop(), url: s };
  }
  return { ref: /^\d+$/.test(s) ? `#${s}` : s };
}
function upsert(list, item, key) {
  const i = list.findIndex((x) => x[key] === item[key]);
  if (i >= 0) list[i] = { ...list[i], ...item }; else list.push(item);
}

function ghJson(ctx, args) {
  const out = sh("gh", args, { cwd: ctx.root, soft: true });
  if (!out) return null;
  try { return JSON.parse(out); } catch { return null; }
}
function ghPr(ctx, ref) {
  const j = ghJson(ctx, ["pr", "view", String(ref), "--json", "number,url,state,isDraft,headRefName,baseRefName"]);
  if (!j) return null;
  const state = j.state === "MERGED" ? "merged" : j.state === "CLOSED" ? "closed" : j.isDraft ? "draft" : "open";
  return { number: j.number, url: j.url, branch: j.headRefName, base: j.baseRefName, state, checked: now() };
}
// network outside the lock; results are merged into a fresh read
function observe(ctx, prog) {
  const prs = new Map();
  for (const t of Object.values(prog.tickets)) {
    if (t.status === "done") continue;
    for (const pr of t.prs) if (!prs.has(pr.number) && !(["merged", "closed"].includes(pr.state) && pr.checked)) prs.set(pr.number, ghPr(ctx, pr.url || pr.number));
  }
  return { prs };
}
function applyObserved(prog, { prs }) {
  let changed = false;
  const pr = (x) => { const o = prs.get(x.number); if (!o) return x; changed = true; return { ...x, ...o }; };
  for (const t of Object.values(prog.tickets)) t.prs = t.prs.map(pr);
  return changed;
}

// ---------- pure logic ----------
export function deriveStatuses(tickets, prog) {
  const st = {};
  for (const t of tickets) {
    const e = prog.tickets[t.id];
    const status = STATUSES.includes(e?.status) ? e.status : "todo";
    const prs = e?.prs || [];
    const note = status !== "done" && !e?.reopened && prs.length && prs.every((x) => x.state === "merged") ? "PRs merged: run /dt-check-merged" : "";
    st[t.id] = { status, note, blocked: false };
  }
  for (const t of tickets) st[t.id].blocked = st[t.id].status === "todo" && !t.blocked_by.every((b) => st[b]?.status === "done");
  return st;
}

function dependencyWarning(t, st) {
  const blocked = t.blocked_by.filter((id) => st[id]?.status !== "done");
  if (!blocked.length) return "";
  const suggestion = blocked.length === 1 && st[blocked[0]]?.status === "review"
    ? `; ticket ${blocked[0]} is in review — suggest stacking this PR by branching off its review branch; ask before changing the branch or PR base`
    : "";
  return `${t.id}: blocked by ${blocked.join(", ")}${suggestion}`;
}

export function ticketStartWarnings(tickets, prog, id, { resume = false } = {}) {
  const t = findTicket(tickets, id), st = deriveStatuses(tickets, prog), saved = prog.tickets[t.id];
  const warnings = [];
  if (st[t.id].status === "done") warnings.push(`ticket ${t.id} is done; starting again reopens it`);
  if (!saved?.reopened && saved?.prs?.length && saved.prs.every((pr) => pr.state === "merged")) warnings.push(`ticket ${t.id} PRs are merged: use /dt-check-merged rather than treating old PRs as new work`);
  if (!resume) {
    if (prog.gates.G2?.state !== "approved") warnings.push("plan approval required (/dt-approve-plan); overriding does not approve it");
    for (const blocker of [...(prog.blockers || []), ...(saved?.blockers || [])]) warnings.push(`saved blocker: ${blocker}`);
    const dependency = dependencyWarning(t, st);
    if (dependency) warnings.push(dependency);
    const peers = tickets.filter((p) => p.id !== t.id && ["in_progress", "review"].includes(st[p.id].status));
    for (const peer of peers) {
      const shared = t.touches.filter((m) => peer.touches.includes(m));
      if (shared.length) warnings.push(`${t.id}: touches ${shared.join(", ")}, already in flight in ticket ${peer.id}`);
      if (t.unsafe_with.includes(peer.id) || peer.unsafe_with.includes(t.id)) warnings.push(`${t.id}: unsafe to run with ${peer.id}`);
    }
  }
  return warnings;
}

export function pickReady(tickets, st, wanted) {
  const inFlight = tickets.filter((t) => ["in_progress", "review"].includes(st[t.id].status));
  const busy = new Set(inFlight.flatMap((t) => t.touches));
  const candidates = wanted ? tickets.filter((t) => t.id === pad(wanted)) : tickets;
  if (wanted && !candidates.length) fail(`no ticket ${pad(wanted)}`);
  const reasons = [];
  for (const t of candidates) {
    const s = st[t.id];
    if (s.status !== "todo") { reasons.push(`${t.id}: ${s.status}`); continue; }
    const dependency = dependencyWarning(t, st);
    if (dependency) { reasons.push(dependency); continue; }
    const clash = t.touches.filter((m) => busy.has(m));
    if (clash.length) { reasons.push(`${t.id}: touches ${clash.join(", ")}, already in flight`); continue; }
    const unsafe = inFlight.filter((f) => t.unsafe_with.includes(f.id) || f.unsafe_with.includes(t.id));
    if (unsafe.length) { reasons.push(`${t.id}: unsafe to run with ${unsafe.map((f) => f.id).join(", ")}`); continue; }
    return t;
  }
  fail(`no ready ticket:\n  ${reasons.join("\n  ")}`);
}

export function pairs(tickets) {
  const out = [];
  for (let i = 0; i < tickets.length; i++) for (let j = i + 1; j < tickets.length; j++) {
    const a = tickets[i], b = tickets[j];
    if (a.blocked_by.includes(b.id) || b.blocked_by.includes(a.id)) continue;   // never concurrent anyway
    const shared = a.touches.filter((m) => b.touches.includes(m));
    const unsafe = a.unsafe_with.includes(b.id) || b.unsafe_with.includes(a.id);
    if (shared.length || unsafe) out.push(`${a.id}+${b.id}: ${shared.length ? `share ${shared.join(", ")}` : "marked unsafe_with"}`);
  }
  return out;
}

const cell = (t, s, laneOf) => [`${t.id} ${t.title}`, s.blocked ? "🔒" : "", t.kind === "HITL" ? "HITL" : "", laneOf[t.id] || "", s.note].filter(Boolean).join(" · ");
export function kanbanTable(tickets, st, laneOf = {}) {
  const lists = STATUSES.map((c) => tickets.filter((t) => st[t.id].status === c).map((t) => cell(t, st[t.id], laneOf)));
  const rows = Math.max(1, ...lists.map((l) => l.length));
  const lines = [`| ${STATUSES.join(" | ")} |`, `|${STATUSES.map(() => "---").join("|")}|`];
  for (let i = 0; i < rows; i++) lines.push(`| ${lists.map((l) => l[i] || "").join(" | ")} |`);
  return lines.join("\n");
}

export function dagMermaid(tickets, st) {
  const q = (s) => s.replace(/"/g, "#quot;");
  const lines = ["flowchart LR"];
  for (const t of tickets) lines.push(`  T${t.id}["${t.id} ${q(t.title)}${t.kind === "HITL" ? " (HITL)" : ""}"]:::${st[t.id].status}`);
  for (const t of tickets) for (const b of t.blocked_by) lines.push(`  T${b} --> T${t.id}`);
  lines.push("  classDef todo fill:#f3f4f6,stroke:#9ca3af", "  classDef in_progress fill:#fef3c7,stroke:#d97706",
    "  classDef review fill:#dbeafe,stroke:#2563eb", "  classDef done fill:#dcfce7,stroke:#16a34a");
  return lines.join("\n");
}

// G0 records that the project exists; G2 is the plan (brief + tickets). G1 and G4 are retired.
const GATE_ICON = { approved: "✅", pending: "⏳", changes: "🔁" };
export function gateLine(prog) {
  return `Plan ${GATE_ICON[prog.gates.G2?.state] || "–"}`;
}

export function phaseOf(prog, { tickets, st }) {
  const g = prog.gates.G2?.state;
  if (g !== "approved") return `planning${g === "pending" ? ": plan approval pending" : g === "changes" ? ": plan changes requested" : ""}`;
  if (tickets.length && tickets.every((t) => st[t.id].status === "done")) return "done";
  return "build";
}

// Suggests the next epic to start when the current one is finished (T2 only); "" while open.
// Works from a collect/readFeatureStatus snapshot. An all-done but not yet archived epic names
// the next roadmap entry; an already archived epic (fresh tickets dir, no open tickets) names the
// current roadmap entry, which is the next epic to start.
export function nextEpicHint(d) {
  const { feature, epic, tickets = [], st = {}, prog = {}, collection = null } = d;
  if (feature?.tier !== "T2" || !epic) return "";
  if (collection) return ""; // collections drive the epic loop from their manifest, not from hint text
  if (tickets.length) {
    if (tickets.some((t) => st[t.id]?.status !== "done")) return "";
    return epic.next
      ? `all tickets done — next epic: ${epic.next.n} ${epic.next.title} — start it from docs/direction.md`
      : "all tickets done — no future epics left in docs/direction.md: the T2 project is complete";
  }
  // No open tickets: the epic just closed, so the roadmap's first entry is the next epic to start.
  if (!epic.n) return "the T2 project is complete — no future epics left in docs/direction.md";
  return `next epic: ${epic.n} ${epic.title} — write its tickets and start it`;
}

export function ago(s, nowMs = Date.now()) {
  if (!s) return "never";
  const t = Date.parse(/T/.test(s) ? s : `${s.replace(" ", "T")}Z`);
  if (Number.isNaN(t)) return s;
  const m = Math.round((nowMs - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}
const statusOnly = (value) => /^\s*\/dt-status(?:\s|$)/.test(value || "");
// Retired drift handovers in old progress files never route a session.
const advisoryDrift = (value) => /^\s*(?:\/dt-drift(?:\s|$)|\/dt-approve\s+drift(?:\s|$)|(?:Gate\s*4|G4|Architecture drift)\b)/i.test(value || "");
const prLabel = (x) => `#${x.number}${x.state ? ` ${x.state}` : ""}`;
const issueLabel = (x) => `${x.ref}${x.state ? ` ${x.state}` : ""}`;
function checkedLabel(prs, nowMs) {
  const times = prs.map((x) => x.checked);
  if (times.some((x) => !x)) return " (not checked)";
  return ` (checked ${ago(times.sort()[0], nowMs)})`;
}

export function renderBrief({ slug, feature, prog, tickets, st, phase, lanes = [], next, epic, refreshFailed = 0, nowMs = Date.now(), collection = null }) {
  const lines = [`**${slug}** · ${[feature.tier, feature.type].filter(Boolean).join(" ")} · ${phase} · saved ${ago(prog.updated, nowMs)}`,
    `- Gates: ${gateLine(prog)}`];
  if (feature.tier === "T2" && epic) {
    if (collection?.current) lines.push(`- Epic: ${epic.n} ${epic.title} · T1 project ${collection.current.slug} · ${epic.remaining - 1} more in docs/direction.md`);
    else lines.push(epic.n ? `- Epic: ${epic.n} ${epic.title} · ${epic.remaining - 1} more in docs/direction.md` : "- Epic: none left — the T2 project is complete");
  }
  const inFlight = tickets.filter((t) => ["in_progress", "review"].includes(st[t.id].status));
  if (tickets.length) {
    const done = tickets.filter((t) => st[t.id].status === "done").length;
    const ready = tickets.filter((t) => st[t.id].status === "todo" && !st[t.id].blocked).map((t) => t.id);
    lines.push(`- Board: ${done}/${tickets.length} done · in flight ${inFlight.length}${inFlight.length ? ` (${inFlight.map((t) => `${t.id} ${st[t.id].status}`).join(", ")})` : ""} · ready: ${ready.slice(0, 6).join(", ") || "none"}`);
  }
  if (lanes.length) lines.push(`- Lanes: ${lanes.join(" · ")}`);
  for (const t of inFlight) {
    const e = prog.tickets[t.id] || ticketDefaults();
    lines.push(`- **${t.id}** ${t.title} · ${[st[t.id].status, e.worktree, st[t.id].note].filter(Boolean).join(" · ")}`);
    if (e.claim) lines.push(`  - Claim: ${e.claim.owner} · ${e.claim.checkout} · acquired ${e.claim.acquired}`);
    if (e.prs.length) lines.push(`  - PRs: ${e.prs.map(prLabel).join(" · ")}${checkedLabel(e.prs, nowMs)}`);
    if (e.issues.length) lines.push(`  - Issues: ${e.issues.map(issueLabel).join(" · ")}`);
    if (e.verification) lines.push(`  - Verified: ${e.verification}`);
    if (e.blockers.length) lines.push(`  - Blockers: ${e.blockers.join(" · ")}`);
    if (e.todo.length) lines.push(`  - Todo: ${e.todo.join(" · ")}`);
    if (e.next && !statusOnly(e.next) && !next.endsWith(e.next)) lines.push(`  - Next: ${e.next}`);
  }
  if (prog.issues.length) lines.push(`- Issues: ${prog.issues.map(issueLabel).join(" · ")}`);
  if (prog.blockers.length) lines.push(`- Blockers: ${prog.blockers.join(" · ")}`);
  if (prog.todo.length) lines.push(`- Todo: ${prog.todo.join(" · ")}`);
  if (refreshFailed) lines.push(`- ⚠ ${refreshFailed} PR refresh${refreshFailed === 1 ? "" : "es"} failed (gh): showing the last saved state`);
  lines.push(`- **Next:** ${next || "none recorded"}`);
  return lines.join("\n");
}

export function resumeInstructions({ slug, dir, next, ctx }) {
  const workspace = ctx ? getWorkspace(getPlugins(ctx)) : null;
  const where = workspace?.resumeWhere?.(ctx) || "T1/T2 ticket work runs in the ticket's worktree (`../<repo>.lane-<id>`) or, when the main checkout is free, directly in it on the ticket branch; T0 tickets, planning and reviews run from the main checkout.";
  const tier = ctx ? readJson(path.join(dir, "feature.json")).tier : "T2";
  const memory = tier === "T2"
    ? `${dir}: feature.json, progress.json, plus docs/direction.md and docs/history.md committed in the repo${fs.existsSync(path.join(dir, "epics.json")) ? " — a collection: each epic is its own T1 project (epics.json)" : " (the current epic's tickets live in tickets/)"}`
    : `${dir}: feature.json, tickets/, progress.json`;
  return [`Resume the dev-turbo feature "${slug}" from the brief above. This session has no other memory of it: ${memory} is the source of truth.`,
    "",
    `1. Next step: ${next || "none recorded — continue from the saved state in the brief above"}`,
    `2. ${where} If this is the wrong checkout, tell me where to open pi and stop.`,
    "3. If the step belongs to a workflow command (/dt-lane, /dt-review, /dt-revise) or closes an epic, read its template in ~/.pi/agent/prompts/ first and follow its rules. Read only what the step needs: the ticket, the plan section it names, the code it touches; never every ticket.",
    `4. Before you stop, hand over, or ask me to approve anything, save the current state with \`node ~/.pi/agent/dt/dt.mjs progress ${slug} [--ticket ID] ...\` (it replaces the old state; never edit progress.json by hand).`].join("\n");
}

// ---------- reading a feature ----------
function laneInfo(ctx, slug) {
  const saved = loadProgress(ctx, slug).tickets;
  const workspace = getWorkspace(getPlugins(ctx));
  if (workspace?.laneInfo) return workspace.laneInfo(ctx, slug, { saved, git, pad });
  const prefix = `ticket/${slug}-`, laneOf = {}, labels = [];
  const tag = (b, label) => {
    if (!b) return;
    const id = Object.entries(saved).find(([, t]) => t.branch === b)?.[0] || (b.startsWith(prefix) ? b.slice(prefix.length) : "");
    if (/^\d+$/.test(id)) laneOf[pad(id)] = label;
  };
  let dir = "";
  for (const line of (git(["worktree", "list", "--porcelain"], { cwd: ctx.mainRoot, soft: true }) || "").split("\n")) {
    if (line.startsWith("worktree ")) dir = line.slice(9);
    else if (line.startsWith("branch refs/heads/")) tag(line.slice("branch refs/heads/".length), path.basename(dir));
  }
  return { laneOf, labels };
}

// T0/T1 projects approved before the plan gate existed only recorded G0: that approval covered their single ticket.
export function legacyQuickPlan(feature, prog) {
  if ((feature.tier || "T2") !== "T2" && prog.gates.G0?.state === "approved" && !prog.gates.G2) prog.gates.G2 = prog.gates.G0;
  return prog;
}

function collect(ctx, slug, { gh = true } = {}) {
  const p = mustFeature(ctx, slug);
  const feature = readJson(p.feature);
  const collection = feature.tier === "T2" ? epicCollection(ctx, slug, { p }) : null;
  // In a collection the umbrella's board IS the current epic's T1 board (own tickets/progress);
  // anything left in the umbrella folder (legacy inline tickets) is stale and never surfaced.
  const epicP = collection?.current && fs.existsSync(P(ctx, collection.current.slug).feature) ? collection.current.slug : slug;
  const tickets = loadTickets(ctx, epicP);
  let prog = loadProgress(ctx, epicP);
  let refreshFailed = 0;
  if (gh && !DRY) {
    const obs = observe(ctx, prog);
    refreshFailed = [...obs.prs.values()].filter((v) => !v).length;
    // observed facts do not count as a saved step: "updated" stays the time of the last checkpoint
    if (obs.prs.size) prog = updateProgress(ctx, slug, (fresh) => applyObserved(fresh, obs), { touch: false });
  }
  legacyQuickPlan(feature, prog);
  const hasPlan = fs.existsSync(p.direction) || fs.existsSync(p.spec);
  // A saved T2 roadmap (or legacy spec) and tickets can use the unified approval in place of a pending
  // architecture gate. Only the user's approval writes a G2 decision to disk.
  if (!prog.gates.G2 && prog.gates.G0?.state === "approved" && prog.gates.G1?.state === "pending" && hasPlan && tickets.length) {
    prog.gates.G2 = { ...prog.gates.G1 };
  }
  const st = deriveStatuses(tickets, prog);
  return { p, feature, tickets, prog, st, refreshFailed, hasPlan, epic: epicInfo(p),
    collection: feature.tier === "T2" ? epicCollection(ctx, slug, { p }) : null, phase: phaseOf(prog, { tickets, st }) };
}

// Recorded next steps written before the approval rename still route to the current command.
const normalizeNext = (s) => String(s || "").replace(/\/dt-approve(?:\s+plan)?(?=\s|$)/g, "/dt-approve-plan");

// Only recorded next steps surface on resume; nothing is inferred from the state.
function nextOf(d) {
  const inFlight = d.tickets.filter((t) => ["in_progress", "review"].includes(d.st[t.id].status));
  const ticketNext = inFlight.map((t) => {
    const n = d.prog.tickets[t.id]?.next;
    return n && !statusOnly(n) && !advisoryDrift(n) && (n.startsWith("/") ? n : `${t.id}: ${n}`);
  }).find(Boolean);
  const saved = (!statusOnly(d.prog.next) && !advisoryDrift(d.prog.next) && d.prog.next) || "";
  return { next: normalizeNext(saved || ticketNext || "") };
}

// Read-only snapshot for the /dt-status extension. No observers, writers or lane actions.
export function readFeatureStatus(ctx, slug) {
  const p = mustFeature(ctx, slug);
  if (!fs.existsSync(p.progress)) fail(`missing ${p.progress}: cannot report saved ticket completion`);
  const d = collect(ctx, slug, { gh: false });
  return { ...d, ...nextOf(d) };
}

function listFeatures(ctx) {
  if (!fs.existsSync(ctx.featuresBase)) return [];
  return fs.readdirSync(ctx.featuresBase).filter((s) => fs.existsSync(path.join(ctx.featuresBase, s, "feature.json"))).map((slug) => {
    try {
      const d = collect(ctx, slug, { gh: false });
      const { next } = nextOf(d);
      const done = d.tickets.filter((t) => d.st[t.id].status === "done").length;
      const board = d.collection?.current
        ? ` · collection · current ${d.collection.current.n} ${d.collection.current.title} (${d.collection.current.slug})`
        : d.tickets.length ? ` · ${done}/${d.tickets.length} done` : "";
      const owned = d.feature.tier === "T1" ? collectionForEpic(ctx, slug) : null;
      return { slug, tier: d.feature.tier || "", type: d.feature.type || "", phase: d.phase, next, updated: d.prog.updated,
        label: `${slug} · ${d.phase}${board}${owned ? ` · epic of ${owned.umbrella}` : ""} · ${ago(d.prog.updated)} · next: ${next}` };
    } catch (e) {
      return { slug, error: e.message, updated: "", label: `${slug} · unreadable: ${e.message}` };
    }
  }).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

// ---------- commands ----------
function cmdInfo(ctx) {
  if (flag("--json")) return console.log(JSON.stringify(ctx, null, 2));
  const workspace = getWorkspace(getPlugins(ctx));
  const lines = workspace?.infoLines
    ? workspace.infoLines(ctx)
    : [`repo: ${ctx.key}`, `root: ${ctx.root}${ctx.isWorktree ? " (worktree)" : ""}`, `main: ${ctx.main}`, `branch: ${ctx.branch || "(detached)"}`,
      `features: ${ctx.featuresBase} (outside the repo, shared by lanes)`,
      `checks: ${ctx.checks || "(unset: ask once, then `dt.mjs config set checks \"<cmd>\"`)"}`];
  if (ctx.plugins?.length) lines.push(`plugins: ${ctx.plugins.join(", ")}`);
  console.log(lines.join("\n"));
}

function cmdConfig(ctx, args) {
  const [verb, key, value] = args;
  if (verb !== "set" || key !== "checks" || value === undefined) fail('usage: dt.mjs config set checks "<cmd>"');
  const c = loadConfig();
  c.repos = c.repos || {};
  c.repos[ctx.key] = { ...(c.repos[ctx.key] || {}), checks: value };
  saveConfig(c);
  console.log(`saved checks for ${ctx.key} in ${CONFIG_PATH}`);
}

function cmdResume(ctx, slug) {
  if (!slug) {
    const list = listFeatures(ctx);
    if (flag("--json")) return console.log(JSON.stringify(list, null, 2));
    if (!list.length) return console.log(`no features in ${ctx.featuresBase}`);
    return console.log(`${list.map((f) => f.label).join("\n")}\n\nbrief: dt.mjs resume <slug>`);
  }
  const d = collect(ctx, slug, { gh: !flag("--no-gh") });
  const { next } = nextOf(d);
  const brief = renderBrief({ slug, ...d, lanes: laneInfo(ctx, slug).labels, next });
  const instructions = resumeInstructions({ slug, dir: d.p.dir, next, ctx });
  if (flag("--json")) console.log(JSON.stringify({ slug, dir: d.p.dir, phase: d.phase, next, brief, instructions }, null, 2));
  else if (flag("--prompt")) console.log(`${brief}\n\n${instructions}`);
  else console.log(brief);
}

const PROGRESS_UPDATES = ["--release-claim", "--next", "--blocker", "--no-blockers", "--todo", "--no-todo", "--verification", "--status", "--branch", "--worktree", "--pr", "--remove-pr", "--issue", "--remove-issue"];
function checkText(name, v) {
  v = String(v ?? "").trim();
  if (v.length > MAX_TEXT) fail(`${name} is ${v.length} characters; keep it under ${MAX_TEXT} (details belong in the PR, the spec or the ticket)`);
  return v;
}
function checkList(name, values) {
  if (values.length > MAX_ITEMS) fail(`${values.length} ${name} items; keep at most ${MAX_ITEMS}`);
  return values.map((v) => checkText(name, v)).filter(Boolean);
}

function cmdProgress(ctx, slug) {
  mustFeature(ctx, slug);
  const plugins = getPlugins(ctx);
  const workspace = getWorkspace(plugins);
  const api = pluginApi();
  const id = opt("--ticket") ? pad(opt("--ticket")) : null;
  if (id) findTicket(loadTickets(ctx, slug), id);
  const allowWorktree = workspace?.allowWorktreeFlag !== false;
  if (flag("--lane")) fail(workspace?.laneFlagError || "--lane was removed; use --worktree PATH");
  if (!allowWorktree && flag("--worktree")) fail(workspace?.worktreeFlagError || "--worktree is not supported");
  const extraFlags = collectHookArray(plugins, "progressFlags", { ctx });
  const updateFlags = [...PROGRESS_UPDATES, ...extraFlags];
  if (!updateFlags.some(flag)) {
    const prog = compactProgress(loadProgress(ctx, slug));
    return console.log(JSON.stringify(id ? { ticket: id, ...(prog.tickets[id] || { status: "todo" }) } : prog, null, 2));
  }
  const ticketOnly = allowWorktree ? ["--verification", "--status", "--branch", "--worktree", "--pr", "--remove-pr"] : ["--verification", "--status", "--branch", "--pr", "--remove-pr"];
  if (!id && ticketOnly.some(flag)) fail(`${ticketOnly.slice(0, -1).join(", ")} and ${ticketOnly.at(-1)} need --ticket ID`);
  const status = opt("--status");
  if (status && !STATUSES.includes(status)) fail(`--status must be one of ${STATUSES.join(", ")}`);
  const next = flag("--next") ? checkText("next", opt("--next", "")) : null;
  const blockers = flag("--no-blockers") ? [] : opts("--blocker").length ? checkList("blocker", opts("--blocker")) : null;
  const todo = flag("--no-todo") ? [] : opts("--todo").length ? checkList("todo", opts("--todo")) : null;
  const verification = flag("--verification") ? checkText("verification", opt("--verification", "")) : null;
  const useGh = !flag("--no-gh") && !DRY;
  const prs = opts("--pr").map((ref) => { const parsed = parsePrRef(ref); return (useGh && ghPr(ctx, parsed.url || parsed.number)) || parsed; });
  const issues = opts("--issue").map(parseIssue);
  const pluginUpdates = plugins.map((p) => p?.hooks?.parseProgressUpdate?.({ ctx, slug, id, api }));
  const prog = updateProgress(ctx, slug, (prog) => {
    const e = id ? ticketOf(prog, id) : prog;
    if (id) assertClaim(e, opt("--owner"));
    for (let i = 0; i < plugins.length; i++) {
      plugins[i]?.hooks?.applyProgressUpdate?.({ ctx, slug, id, entry: e, prog, parsed: pluginUpdates[i], owner: opt("--owner"), api });
    }
    if (flag("--release-claim")) {
      if (!opt("--owner")) fail("--release-claim needs --owner");
      if (id) e.claim = null;
      else for (const saved of Object.values(prog.tickets)) if (saved.claim?.owner === opt("--owner")) saved.claim = null;
    }
    if (next !== null) e.next = next;
    if (blockers) e.blockers = blockers;
    if (todo) e.todo = todo;
    for (const i of issues) upsert(e.issues, i, "ref");
    for (const ref of opts("--remove-issue")) e.issues = e.issues.filter((x) => x.ref !== parseIssue(ref).ref);
    if (id) {
      if (verification !== null) e.verification = verification;
      if (status) e.status = status;
      if (flag("--branch")) e.branch = checkText("branch", opt("--branch", ""));
      if (allowWorktree && flag("--worktree")) {
        const worktree = checkText("worktree", opt("--worktree", ""));
        if (worktree && !path.isAbsolute(worktree)) fail("--worktree needs an absolute path");
        if (worktree) e.worktree = worktree;
        else delete e.worktree;
      }
      if (e.reopened && prs.some((pr) => !e.prs.some((old) => old.number === pr.number))) delete e.reopened;
      for (const x of prs) upsert(e.prs, x, "number");
      for (const ref of opts("--remove-pr")) e.prs = e.prs.filter((x) => x.number !== parsePrRef(ref).number);
      if (e.prs.length > MAX_ITEMS || e.issues.length > MAX_ITEMS) fail(`keep at most ${MAX_ITEMS} PRs and issues per ticket`);
      e.updated = now();
    }
  });
  notifyFeaturesWrite(ctx, slug, `dt: progress ${slug}${id ? ` ticket ${id}` : ""}`);
  const shown = compactProgress(prog);
  console.log(`${DRY ? "(dry-run) would save" : "saved"} ${id ? `ticket ${id}` : "feature"} progress for ${slug}:\n${JSON.stringify(id ? shown.tickets[id] || { status: "todo" } : { next: shown.next, blockers: shown.blockers, todo: shown.todo, issues: shown.issues }, null, 2)}`);
}

function cmdStatus(ctx, slug) {
  const col = epicCollection(ctx, slug);
  if (col) {
    const up = P(ctx, slug);
    const rows = col.epics.map((e) => {
      const cp = P(ctx, e.slug);
      const live = fs.existsSync(cp.feature);
      const prog = readJson(cp.progress);
      const n = live ? Object.keys(prog.tickets || {}).length : loadTickets(ctx, e.slug).length;
      const done = live ? Object.values(prog.tickets || {}).filter((t) => t.status === "done").length : 0;
      const count = live ? ` · ${done}/${n} done` : n ? ` · ${n} pending ticket${n === 1 ? "" : "s"}` : "";
      const ready = e.state === "current" && !live ? (n ? " · approve with /dt-approve-plan" : " · start with /dt-start") : "";
      return `- ${e.n} ${e.title} · ${e.state}${count} · project ${e.slug}${ready}`;
    });
    const prog = readJson(up.progress);
    console.log([`${slug}: T2 collection · ${gateLine(prog)}`, "", ...rows, "", `next: ${prog.next || "none recorded"}`].join("\n"));
    return;
  }
  const d = collect(ctx, slug, { gh: !flag("--no-gh") });
  const { laneOf } = laneInfo(ctx, slug);
  const unsafe = pairs(d.tickets);
  const lines = [`${slug}: ${d.phase} · ${gateLine(d.prog)}`, "", d.tickets.length ? kanbanTable(d.tickets, d.st, laneOf) : "no tickets yet", "",
    ...(d.tickets.length ? ["```mermaid", dagMermaid(d.tickets, d.st), "```", ""] : []),
    `pairs that must not run together: ${unsafe.length ? "\n  " + unsafe.join("\n  ") : "none"}`];
  const hint = nextEpicHint(d);
  if (hint) lines.push(hint);
  console.log(lines.join("\n"));
}

function ticketState(e) {
  if (!e) return "";
  const lines = [];
  if (e.claim) lines.push(`  claim: ${e.claim.owner} in ${e.claim.checkout}`);
  if (e.verification) lines.push(`  verified: ${e.verification}`);
  if (e.blockers?.length) lines.push(`  blockers: ${e.blockers.join(" · ")}`);
  if (e.todo?.length) lines.push(`  todo: ${e.todo.join(" · ")}`);
  if (e.prs?.length) lines.push(`  PRs: ${e.prs.map(prLabel).join(" · ")}`);
  if (e.next) lines.push(`  next: ${e.next}`);
  return lines.length ? `\nsaved state (${ago(e.updated)}):\n${lines.join("\n")}` : "";
}
function describe(ctx, slug, t, where) {
  const overlayType = t.verify || "service";
  const overlay = ctx.pluginDocs?.overlays?.[overlayType] || path.join(DT_DIR, "overlays", `${overlayType}.md`);
  return [`ticket ${t.id} "${t.title}" (${t.kind}) ${where}`, `  ticket: ${t.file}`, `  touches: ${t.touches.join(", ") || "(none listed)"}`,
    `  overlay: ${overlay}`, `  checks: ${ctx.checks || "(unset)"}`,
    `  progress: dt.mjs progress ${slug} --ticket ${t.id} ...`].join("\n");
}

// Feature docs kept in the repo are workflow state, not code: they never block branching.
function dirty(ctx) {
  const workspace = getWorkspace(getPlugins(ctx));
  if (workspace?.dirty) return workspace.dirty(ctx, { git });
  // Feature folders live outside the repository; a retired in-repo docs/features (committed
  // or leftover) never counts as uncommitted changes either.
  return git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".", ":(exclude)docs/features"], { cwd: ctx.root, raw: true });
}

function dirtyWarning(ctx, status) {
  const records = status.split("\0"), changes = [];
  let staged = 0, unstaged = 0, untracked = 0, conflicted = 0;
  const quote = (value) => JSON.stringify(value.length > 200 ? `${value.slice(0, 197)}…` : value).replace(/\x7f/g, "\\u007f");
  for (let i = 0; i < records.length; i++) {
    if (!records[i]) continue;
    const xy = records[i].slice(0, 2), destination = records[i].slice(3);
    const source = /[RC]/.test(xy) ? records[++i] : null;
    if (xy === "??") untracked++;
    else if (["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(xy)) conflicted++;
    else {
      if (xy[0] !== " ") staged++;
      if (xy[1] !== " ") unstaged++;
    }
    changes.push(`${xy} ${source === null ? quote(destination) : `${quote(source)} -> ${quote(destination)}`}`);
  }
  return ["working tree is not clean",
    `  checkout: ${quote(ctx.root)} · branch: ${quote(ctx.branch || "(detached HEAD)")}`,
    `  ${changes.length} changed paths: ${staged} staged, ${unstaged} unstaged, ${untracked} untracked, ${conflicted} conflicted (staged/unstaged can overlap)`,
    ...changes.slice(0, 10).map((change) => `  ${change}`),
    ...(changes.length > 10 ? [`  … ${changes.length - 10} more paths`] : []),
    "  Inspect all paths: git status --short; unstaged: git diff; staged: git diff --cached.",
  ].join("\n");
}

function assertClaim(saved, owner) {
  if (saved?.claim && saved.claim.owner !== owner) fail(`ticket claimed by ${saved.claim.owner} in ${saved.claim.checkout}; use /dt-lane <id> force there only after checking the previous agent is gone`);
}

// A checkout parked on a branch whose ticket is already closed is free to reuse: closure only
// records done after the ticket's PRs merged, and squash merges leave the branch tip out of
// <main>'s history, so git ancestry cannot be trusted here. A branch without a closed ticket
// for this feature (work in progress, stale leftovers) keeps the worktree fallback.
function closedTicketBranch(current, d) {
  return Boolean(current && d.st[current]?.status === "done");
}

function cmdNext(ctx, slug) {
  mustFeature(ctx, slug);
  // A T2 collection's tickets belong to the current epic's own T1 project: claims, branches and
  // progress all live there. Legacy inline T2s (no manifest) keep their tickets in the T2 folder.
  const col = epicCollection(ctx, slug);
  if (col?.current) {
    const child = P(ctx, col.current.slug);
    if (!fs.existsSync(child.feature)) fail(`the current epic ${col.current.n} ${col.current.title} (project ${col.current.slug}) is not approved yet — ${loadTickets(ctx, col.current.slug).length ? "run /dt-approve-plan" : "start its plan with /dt-start"}`);
    slug = col.current.slug;
  }
  const plugins = getPlugins(ctx);
  const workspace = getWorkspace(plugins);
  const api = pluginApi();
  const usesWorktrees = workspace?.usesWorktrees !== false;
  const allowSwitch = Boolean(workspace?.allowCheckoutSwitch);
  const wanted = opt("--ticket"), owner = opt("--owner");
  const override = flag("--override"), checking = flag("--check-only"), force = flag("--force");
  if (!owner && !DRY) fail("next needs --owner <session ID>; /dt-lane supplies it");
  if ((override || checking || force) && !wanted) fail("--override, --check-only and --force need an explicit --ticket ID");
  const warnings = new Set();
  // All cleanliness guards inspect the same checkout before any Git writes.
  // Keep the snapshot local to this invocation, including a clean (empty) result.
  let dirtySnapshot;
  const checkoutDirty = () => dirtySnapshot ??= dirty(ctx);
  const enforce = (condition, message) => {
    if (!condition) return;
    if (message === "working tree is not clean") message = dirtyWarning(ctx, checkoutDirty());
    if (!override && !checking) fail(message + "; use an explicit --override to start anyway");
    warnings.add(message);
  };
  const cur = ctx.branch.match(new RegExp(`^ticket/${esc(slug)}-(\\d+)$`));
  const d = collect(ctx, slug, { gh: false });
  if (!d.tickets.length) fail(`no tickets for ${slug}`);
  // T0 work stays uncommitted on whatever branch is checked out: no Git writes or clean-tree checks.
  const local = d.feature.tier === "T0";
  const current = Object.entries(d.prog.tickets).find(([, t]) => t.branch && t.branch === ctx.branch)?.[0] || (cur && pad(cur[1]));
  const switching = current && d.st[current]?.status !== "done" && wanted && pad(wanted) !== current;
  // Only a WORKTREE checkout (or a non-worktree workspace that forbids checkout switching)
  // cannot start another ticket from its branch. The main checkout with an in-place ticket
  // stays free to spawn worktrees for the other tickets (see reserve).
  if (!allowSwitch) enforce((!usesWorktrees || ctx.isWorktree) && switching, `this checkout is on ticket ${current}'s branch; finish it or use another lane`);
  const savedWanted = wanted && d.prog.tickets[pad(wanted)];
  const resume = !switching && current && d.st[current]?.status !== "done" ? current
    : savedWanted?.branch && (["todo", "in_progress", "review"].includes(d.st[pad(wanted)]?.status) || override) ? pad(wanted)
    : local && savedWanted && ["in_progress", "review"].includes(d.st[pad(wanted)]?.status) ? pad(wanted) : null;
  if (workspace?.checkCheckoutLocation) {
    workspace.checkCheckoutLocation({ ctx, slug, wanted, resume, local, prog: d.prog, enforce, pad });
  } else {
    enforce(ctx.isWorktree && !resume && !local, "run this from the main checkout, not from a lane worktree");
  }
  let t, previous, branch, where, here;
  const released = [];
  const reserve = (prog) => {
    legacyQuickPlan(d.feature, prog);
    const st = deriveStatuses(d.tickets, prog);
    t = wanted ? findTicket(d.tickets, wanted) : resume ? findTicket(d.tickets, resume) : pickReady(d.tickets, st);
    const e = ticketOf(prog, t.id);
    for (const message of ticketStartWarnings(d.tickets, prog, t.id, { resume: Boolean(resume) && ["in_progress", "review"].includes(e.status) })) enforce(true, message);
    if (!resume && e.status === "review") enforce(true, `ticket ${t.id} is in review`);
    if ((checking || override) && e.status === "review") warnings.add(`ticket ${t.id} is in review; continuing code work may invalidate that review`);
    const real = (p) => fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
    let peers = null, scanError = null;
    const scanPeers = () => {
      if (peers === null) {
        try { peers = otherCheckoutSessions(ctx.root); }
        catch (error) { scanError = error.message; peers = undefined; }
      }
      return peers;
    };
    const occupied = Object.entries(prog.tickets).filter(([id, saved]) => id !== t.id && saved.claim?.checkout && real(saved.claim.checkout) === real(ctx.root));
    const busy = occupied.length || switching;
    if (busy) {
      // A WORKTREE checkout (or a non-worktree workspace) hosting another ticket cannot spawn a
      // separate worktree. From a worktree-capable main checkout, only force/override keep the
      // old strictness (they imply working here).
      if (!usesWorktrees || ctx.isWorktree || force || override) {
        enforce(!allowSwitch || !wanted, `this checkout is claimed for ticket ${occupied[0]?.[0] || current}; finish it or use another lane`);
        enforce(checkoutDirty(), "working tree is not clean");
        const scanned = scanPeers() ?? [];
        if (scanError) enforce(true, `cannot verify no active session for this checkout: ${scanError}`);
        enforce(scanned.length, `this checkout has another active session (PID ${scanned.join(", ")}); stop it before switching tickets`);
        // An override shares the checkout rather than unfencing another active ticket.
        if (override && occupied.length) warnings.add(`this checkout also has ticket claims ${occupied.map(([id]) => id).join(", ")}; those agents are not stopped`);
        if (allowSwitch && !override) for (const [id, saved] of occupied) {
          released.push([id, saved.claim]);
          saved.claim = null;
        }
      }
      // A busy MAIN checkout (it hosts an in-place ticket) still spawns worktrees for other
      // tickets: git worktree add never touches the main working tree, so a dirty tree or an
      // active session here does not block the spawn; inPlace stays off instead.
    } else {
      enforce(!local && (!resume || force || override) && checkoutDirty(), "working tree is not clean");
    }
    previous = { ...e };
    const checkout = e.claim?.checkout || (usesWorktrees ? e.worktree : "");
    enforce(checkout && real(checkout) !== real(ctx.root), `ticket ${t.id} belongs to checkout ${checkout}; open pi there`);
    if (!force) enforce(e.claim && e.claim.owner !== owner, `ticket claimed by ${e.claim?.owner} in ${e.claim?.checkout}; takeover does not stop the previous agent`);
    runHookAll(plugins, "beforeNextReserve", { ctx, slug, ticket: t, entry: e, prog, feature: d.feature, wanted, resume, local, override, checking, enforce, api });
    const hookBranch = runHookFirst(plugins, "branchName", { ctx, slug, ticket: t, entry: e, feature: d.feature, local, api });
    branch = e.branch || (hookBranch !== undefined ? hookBranch : (local ? "" : `ticket/${slug}-${t.id}`));
    enforce(!local && resume && (!["in_progress", "review"].includes(e.status) || ctx.branch !== branch) && checkoutDirty(), "working tree is not clean");
    if (usesWorktrees) {
      // A free main checkout (on the main branch, clean, unclaimed, no other active session)
      // hosts the ticket in place: branch it here instead of spawning a disposable worktree.
      // A checkout parked on a closed ticket branch of this feature counts as free too: the
      // branch is merged (closure only records done after its PRs merged), the checkout is on a
      // stale branch, and the new ticket branches off origin/<main> without touching it.
      const mergedAway = ctx.branch !== ctx.main && closedTicketBranch(current, d);
      const inPlace = !local && !resume && !ctx.isWorktree && !switching && !occupied.length && !checkout
        && (ctx.branch === ctx.main || mergedAway) && !checkoutDirty() && scanPeers()?.length === 0;
      here = local || inPlace || ((override || checking) && (ctx.isWorktree || switching || Boolean(checkout) || occupied.length));
      where = here ? ctx.root : e.worktree || (resume ? ctx.root : path.join(path.dirname(ctx.mainRoot), `${path.basename(ctx.mainRoot)}.lane-${t.id}`));
      if (!here && !resume) enforce(fs.existsSync(where), `${where} already exists`);
      if (!local && (ctx.isWorktree || !resume || (override && checkout))) e.worktree = where;
    } else {
      here = true;
    }
    if (override && (e.status === "done" || (e.prs.length && e.prs.every((pr) => pr.state === "merged")))) e.reopened = true;
    Object.assign(e, { status: e.status === "review" ? "review" : "in_progress", branch,
      claim: { owner: owner || "dry-run", checkout: ctx.root, acquired: now(), ...(override ? { override: [...warnings] } : {}) }, updated: now() });
    if (!resume) e.next = "write scenarios for the ticket's outcome and see them fail";
    runHookAll(plugins, "afterNextReserve", { ctx, slug, ticket: t, entry: e, previous, resume, local, api });
  };
  if (checking) {
    // Pure preflight: no lock, observers, claims or Git writes.
    reserve(loadProgress(ctx, slug));
    const result = { ticket: t.id, warnings: [...warnings] };
    console.log(flag("--json") ? JSON.stringify(result) : result.warnings.length ? result.warnings.join("\n") : "No start warnings.");
    return;
  }
  const reserved = updateProgress(ctx, slug, reserve);
  for (const message of warnings) console.error(`WARNING (explicit override): ${message}`);
  if (runHookFirst(plugins, "afterNextCommit", { ctx, slug, ticket: t, reserved, api }) === true) return;
  try {
    if (resume) {
      if (branch && ctx.branch !== branch) {
        enforce(checkoutDirty(), "working tree is not clean");
        if (!flag("--no-fetch")) git(["fetch", "--quiet", "origin", branch], { cwd: ctx.root, soft: true });
        run("git", ["switch", ...(usesWorktrees && override ? ["--ignore-other-worktrees"] : []), branch], { cwd: ctx.root });
      }
      console.log(`resume: already on ${branch || ctx.branch || "the current checkout"}\n` + describe(ctx, slug, t, "") + ticketState(reserved.tickets[t.id]));
    } else if (local) {
      console.log(describe(ctx, slug, t, `on the current branch ${ctx.branch || "(detached HEAD)"}; leave changes uncommitted`));
    } else {
      if (!flag("--no-fetch")) git(["fetch", "--quiet", "origin", ctx.main], { cwd: ctx.root, soft: true });
      if (workspace?.createTicketBranch) {
        workspace.createTicketBranch({ ctx, slug, ticket: t, branch, owner, api });
      } else if (here) {
        // Reopen and override starts may already have the local branch; reuse it in place.
        if (git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: ctx.root, soft: true }) !== null) {
          run("git", ["switch", ...(usesWorktrees && override ? ["--ignore-other-worktrees"] : []), branch], { cwd: ctx.root });
        } else {
          run("git", ["switch", "-c", branch, `origin/${ctx.main}`], { cwd: ctx.root });
        }
        run("git", ["push", "-u", "origin", branch], { cwd: ctx.root });
        console.log(describe(ctx, slug, t, `on ${branch} in the current checkout`) + `\n\nmain checkout available, no worktree created; implement ${t.id} here and resume with: /dt-lane ${slug} ${t.id}`);
      } else {
        run("git", ["worktree", "add", "-b", branch, where, `origin/${ctx.main}`], { cwd: ctx.root });
        run("git", ["push", "-u", "origin", branch], { cwd: DRY ? ctx.root : where });
        updateProgress(ctx, slug, (prog) => { assertClaim(ticketOf(prog, t.id), owner); ticketOf(prog, t.id).claim = null; });
        console.log(describe(ctx, slug, t, `in worktree ${where}`) + `\n\nopen pi in ${where} and run: /dt-lane ${slug} ${t.id}`);
      }
    }
  } catch (error) {
    updateProgress(ctx, slug, (prog) => {
      const e = ticketOf(prog, t.id);
      assertClaim(e, owner);
      const created = git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: ctx.root, soft: true }) !== null;
      if (!created || resume) {
        prog.tickets[t.id] = previous;
        for (const [id, claim] of released) ticketOf(prog, id).claim = claim;
      } else e.next = `setup interrupted: ${String(error.message).slice(0, 300)}; resume /dt-lane ${t.id}`;
    });
    throw error;
  }
  notifyFeaturesWrite(ctx, slug, `dt: start ${slug} ticket ${t.id}`);
}

function afterMerge(ctx, slug, id) {
  const workspace = getWorkspace(getPlugins(ctx));
  if (workspace?.afterMerge) return workspace.afterMerge(ctx, slug, id, pluginApi());
  const saved = loadProgress(ctx, slug).tickets[pad(id)];
  const wt = saved?.worktree || path.join(path.dirname(ctx.mainRoot), `${path.basename(ctx.mainRoot)}.lane-${id}`);
  if (fs.existsSync(wt) && fs.realpathSync(wt) === fs.realpathSync(ctx.mainRoot)) {
    // The ticket ran in the main checkout (in place): never remove it. When the closure
    // runs from that checkout while it is still on the ticket branch, switch back to the
    // main branch and delete the local ticket branch so the next ticket can start in place.
    console.log(`retained main checkout ${wt}; the ticket ran in place here`);
    const branch = saved?.branch || `ticket/${slug}-${id}`;
    if (ctx.branch === branch) {
      const back = DRY ? "" : git(["switch", ctx.main], { cwd: ctx.root, soft: true });
      if (back === null && !DRY) console.log(`could not switch back to ${ctx.main}: resolve local changes first, then switch manually`);
      else {
        if (!DRY) git(["branch", "-D", branch], { cwd: ctx.root, soft: true });
        console.log(`switched the main checkout back to ${ctx.main} and deleted local branch ${branch}`);
      }
    }
    return;
  }
  if (fs.existsSync(wt)) {
    const r = DRY ? "" : git(["worktree", "remove", wt], { cwd: ctx.mainRoot, soft: true });
    console.log(r === null ? `could not remove ${wt} (uncommitted changes?): remove it yourself with git worktree remove --force` : `removed worktree ${wt}`);
  }
  const branch = saved?.branch || `ticket/${slug}-${id}`;
  if (!DRY) git(["branch", "-D", branch], { cwd: ctx.mainRoot, soft: true });
}

const GATE_STATE = { approve: "approved", change: "changes", pending: "pending" };

// A gate 3 pending/change on a ticket with no saved PR cannot be closed through
// the merge check's recorded-PR path; only branch discovery can still find it.
// Returns an empty string when the ticket has a recorded PR.
export function unsavedPrWarning(slug, ticket, saved) {
  if (saved?.prs?.length) return "";
  const branch = saved?.branch || `ticket/${slug}-${ticket}`;
  return `note: ticket ${ticket} has no saved PR (expected head ${branch}); /dt-check-merged can only close it by discovering ${branch} on GitHub`;
}

// G0 creates the project and approves its first plan; G2 re-approves a revised plan; G3 closes a ticket.
function cmdGate(ctx, slug, n, decision) {
  const plugins = getPlugins(ctx);
  const api = pluginApi();
  n = +n;
  if (![0, 2, 3].includes(n)) fail("gate number must be 0 (project + plan), 2 (plan) or 3 (ticket); 1 and 4 are retired");
  if (!GATE_STATE[decision]) fail("decision must be approve, change or pending");
  const p = P(ctx, slug);
  const note = checkText("note", opt("--note", "")), ticket = opt("--ticket") ? pad(opt("--ticket")) : null;
  const requirePlan = (tier) => {
    // In a T2 collection the current epic's tickets live in its own T1 project, not the T2 folder.
    const epicSlug = tier === "T2" ? epicCollection(ctx, slug, { p, tier })?.current?.slug : null;
    const target = epicSlug || slug;
    const count = loadTickets(ctx, target).length;
    if (!count) fail(`no tickets in ${P(ctx, target).tickets}: write the plan before approving it`);
    if (tier === "T0" && count !== 1) fail("a T0 plan is exactly one ticket (00); choose T1 or T2 for more");
    if (tier === "T1" && count > 5) fail("a T1 plan has at most 5 tickets; choose T2 for more");
    if (tier === "T2" && count > 5) fail("a T2 epic has at most 5 tickets; close the current epic and start the next one for more");
    // A T2 roadmap is docs/direction.md in the repo (legacy spec.md still accepted).
    if (tier === "T2" && !fs.existsSync(p.direction) && !fs.existsSync(p.spec)) fail(`no ${p.direction}: T2 plans need docs/direction.md with the future epics`);
  };
  if (n === 0) {
    const tier = opt("--tier"), type = opt("--type");
    if (!/^T[012]$/.test(tier || "") || !["web", "device", "service", "cli", "mixed"].includes(type || "")) fail("gate 0 needs --tier T0|T1|T2 and --type web|device|service|cli|mixed");
    if (decision !== "approve") return console.log(`G0 ${decision}: ${note || "(no note)"}; revise the plan in the grill`);
    runHookAll(plugins, "validatePlan", { ctx, slug, tier, type, api });
    requirePlan(tier);
    fs.mkdirSync(p.dir, { recursive: true });
    writeJson(p.feature, { created: now(), ...readJson(p.feature), slug, tier, type });
  }
  mustFeature(ctx, slug);
  const tier = readJson(p.feature).tier || "T2";
  if (n === 2 && decision === "approve") requirePlan(tier);
  if (n === 3) {
    if (!ticket) fail("gate 3 needs --ticket ID (the ticket being merged)");
    findTicket(loadTickets(ctx, slug), ticket);
  }
  const prog = updateProgress(ctx, slug, (prog) => {
    if (n === 3) {
      const e = ticketOf(prog, ticket);
      e.acceptance = { state: GATE_STATE[decision], at: now(), ...(note ? { note } : {}) };
      if (decision === "approve") Object.assign(e, { status: "done", claim: null, next: "", todo: [], blockers: [], updated: now() });
      else e.next = decision === "pending" ? `Gate 3: waiting for the merge decision${note ? ` (${note})` : ""}` : `Gate 3 changes requested: ${note || "see the review on the PR"}`;
    } else {
      const state = { state: GATE_STATE[decision], at: now(), ...(note ? { note } : {}) };
      if (n === 0) prog.gates.G0 = state;
      prog.gates.G2 = state;
    }
    // approvals clear the feature's next step: only the next recorded step surfaces on resume
    prog.next = decision === "approve" ? "" : decision === "pending" ? (n === 3 ? `Gate 3: waiting for my decision${note ? ` (${note})` : ""}` : "/dt-approve-plan") : `${n === 3 ? "Gate 3" : "Plan"} changes requested: ${note || "(no note)"}`;
  });
  if (n === 3 && decision !== "approve") {
    const warn = unsavedPrWarning(slug, ticket, ticketOf(prog, ticket));
    if (warn) console.warn(warn);
  }
  // Approving a T2 collection creates the current epic as its own T1 project in the same step:
  // the first epic's pending tickets were written under <features>/<current-slug>/ at plan time.
  if (n === 0 && decision === "approve") {
    const col = epicCollection(ctx, slug, { p });
    const childSlug = tier === "T2" ? col?.current?.slug : null;
    if (childSlug && !fs.existsSync(P(ctx, childSlug).feature)) {
      const childType = readJson(p.feature).type || "mixed";
      const cp = P(ctx, childSlug);
      fs.mkdirSync(cp.dir, { recursive: true });
      writeJson(cp.feature, { created: now(), slug: childSlug, tier: "T1", type: childType });
      writeJson(cp.progress, { version: 1, updated: now(), next: "", blockers: [], todo: [],
        gates: { G0: { state: "approved", at: now(), note }, G2: { state: "approved", at: now(), note } }, issues: [], tickets: {} });
      notifyFeaturesWrite(ctx, childSlug, `dt: current epic project ${childSlug} created by approving ${slug}`);
      console.log(`current epic created as its own T1 project: ${childSlug}`);
    } else if (tier !== "T2") {
      // A pending epic of a collection approved out of turn becomes its current epic.
      promotePendingEpic(ctx, slug);
    }
  }
  const label = `G${n} ${decision}${ticket ? ` ticket ${ticket}` : ""}`;
  console.log(`${DRY ? "(dry-run) would record " : ""}${label}${DRY ? "" : ` recorded in ${p.progress}`}`);
  if (n === 3 && decision === "approve") {
    afterMerge(ctx, slug, ticket);
    // The last closed ticket of the current epic closes the epic automatically — never on a
    // collection: its epics are their own T1 projects and close through them (below). A gate 3
    // on a collection umbrella can only touch stale inline tickets and must not archive them.
    const col = epicCollection(ctx, slug, { p });
    if (!col) maybeCloseEpic(ctx, slug, tier, prog);
    // A T1 that is a T2 collection's current epic closes that epic when its tickets all passed.
    if (tier !== "T2") {
      const owned = collectionForEpic(ctx, slug);
      if (owned?.epic.state === "current") maybeCloseEpicCollection(ctx, owned.umbrella, owned.epic);
    }
  }
  notifyFeaturesWrite(ctx, slug, `dt: ${label} ${slug}`);
}

// ---------- T2 epics ----------
// A T2 project is a sequence of T1-sized epics. The roadmap (docs/direction.md in the repo)
// lists future epics in build order; the current epic is its first entry. The epic closes
// automatically as soon as its last ticket is done (gate 3 approve): history.md gets a
// generated section, the built entry is pruned from direction.md, tickets and progress are
// archived under epics/<n>-<title>/, and the repo README is checked for a "what shipped"
// mention.
const epicArchiveName = (name) => name.trim().toLowerCase().replace(/[^\w\s-]+/g, "").replace(/\s+/g, "-");
// Strips a trailing marker like "(new)" or "(spike)" from an epic title.
const epicTitle = (title) => title.replace(/\s*\([^)]*\)\s*$/, "").trim();

// Appends a section to a markdown file, separating it from existing content.
function appendSection(file, section) {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const head = existing.trim() ? existing.trimEnd() + "\n\n" : "";
  fs.writeFileSync(file, head + section.trimStart() + "\n");
}

// One section per closed epic: the decision trace of what shipped, not a changelog.
function nextHistoryNumber(file) {
  if (!file || !fs.existsSync(file)) return 1;
  const nums = [...fs.readFileSync(file, "utf8").matchAll(/^##\s+(\d+)\./gm)].map((m) => +m[1]);
  return nums.length ? Math.max(...nums) + 1 : 1;
}
function shippedHistoryEntry(info, tickets, prog, historyFile) {
  const closed = new Date().toISOString().slice(0, 10);
  const oneLine = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const clip = (text, max = 280) => {
    if (text.length <= max) return text;
    const cut = text.slice(0, max);
    const sentence = cut.lastIndexOf(". ");
    if (sentence >= 100) return cut.slice(0, sentence + 1);
    const space = cut.lastIndexOf(" ");
    return `${cut.slice(0, space > 80 ? space : max).trimEnd()}…`;
  };
  const rows = tickets.map((t) => {
    const verification = oneLine(prog.tickets[t.id]?.verification);
    const feature = verification || oneLine(t.outcome) || "merged";
    return `- ${t.id} ${t.title}: ${clip(feature)}`;
  }).join("\n");
  return `## ${nextHistoryNumber(historyFile)}. ${epicTitle(info.title)} (closed ${closed})\n\n${rows}\n`;
}

// Removes the current epic's section (the first `## <n>.` heading) from the roadmap.
function pruneDirectionEntry(file, info) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return false; }
  const lines = text.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^##\\s*${info.n}\\.`).test(l.trim()));
  if (start === -1) return false;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^##\s/.test(lines[i])) { end = i; break; }
  const rest = lines.slice(end).join("\n").trim();
  fs.writeFileSync(file, rest ? rest + "\n" : "");
  return true;
}

// The repo README should mention what shipped. Returns the README path when it does not
// mention the epic (title without a trailing marker), or an empty string when nothing to do.
function readmeNeedsUpdate(ctx, info) {
  const readme = path.join(ctx.mainRoot || ctx.root || "", "README.md");
  if (!fs.existsSync(readme)) return "";
  let text;
  try { text = fs.readFileSync(readme, "utf8"); } catch { return ""; }
  const title = epicTitle(info.title);
  return title && !new RegExp(esc(title), "i").test(text) ? readme : "";
}

// Closes the current epic as soon as its last ticket passes gate 3. No-op for every other
// ticket state: cancelled or rejected tickets keep the epic open.
function maybeCloseEpic(ctx, slug, tier, prog, quiet = false) {
  if (tier !== "T2" || DRY) return;
  const p = P(ctx, slug);
  const info = epicInfo(p);
  if (!info?.n) return;
  const tickets = loadTickets(ctx, slug);
  if (!tickets.length || tickets.some((t) => prog.tickets[t.id]?.status !== "done")) return;
  const name = `${info.n} ${epicTitle(info.title)}`;
  const dir = path.join(p.dir, "epics", epicArchiveName(name));
  if (fs.existsSync(dir)) return; // never archive over an already closed epic
  appendSection(p.history, shippedHistoryEntry(info, tickets, prog, p.history));
  pruneDirectionEntry(p.direction, info);
  withLock(p.progress, () => {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(p.tickets)) fs.renameSync(p.tickets, path.join(dir, "tickets"));
    if (fs.existsSync(p.progress)) fs.renameSync(p.progress, path.join(dir, "progress.json"));
    const next = epicInfo(p);
    const readme = readmeNeedsUpdate(ctx, info);
    const nextName = next?.n ? `${next.n} ${next.title}` : "";
    const fresh = { gates: { G0: prog.gates?.G0, ...(prog.gates?.G2 ? { G2: prog.gates.G2 } : {}) }, updated: now() };
    const steps = [];
    if (readme) steps.push(`update ${readme} with what shipped: ${info.n} ${epicTitle(info.title)}`);
    if (nextName) steps.push(`write the tickets for the next epic: ${nextName}`);
    fresh.next = steps.length ? steps.join("; then ") : "all epics done: the T2 project is complete";
    writeJson(p.progress, fresh);
    fs.mkdirSync(p.tickets, { recursive: true });
    // Quiet mode keeps extension-invoked closes (in-process) from dumping CLI text into the UI.
    if (!quiet) {
      console.log(`epic closed: ${info.n} ${epicTitle(info.title)}`);
      console.log(`  archived -> ${dir}`);
      console.log(`  history entry appended to ${p.history}; ${p.direction} pruned — commit both`);
      if (readme) console.log(`  ${readme} does not mention the shipped epic yet — update it`);
      console.log(nextName ? `next epic: ${nextName} — write its tickets in ${p.tickets} (T1 format)` : "project complete: no future epics left in docs/direction.md");
    }
  });
}

// Closes the current epic of a T2 collection when all its T1 tickets passed gate 3 (or on an
// explicit `epic close`): the same ritual as the inline T2 (history entry, roadmap prune, README
// check), then the epic's whole T1 project is archived under the umbrella and the next pending
// epic becomes current (its pending tickets were written at plan time; approving them activates it).
function maybeCloseEpicCollection(ctx, umbrella, epic, quiet = false) {
  if (DRY) return;
  const up = P(ctx, umbrella);
  const info = epicInfo(up);
  if (!info?.n || info.n !== epic.n) return; // the roadmap must still lead with this epic
  const cp = P(ctx, epic.slug);
  const childProg = readJson(cp.progress);
  const tickets = loadTickets(ctx, epic.slug);
  if (!tickets.length || !childProg?.tickets || tickets.some((t) => childProg.tickets[t.id]?.status !== "done")) return;
  const name = `${info.n} ${epicTitle(info.title)}`;
  const dir = path.join(up.dir, "epics", epicArchiveName(name));
  if (fs.existsSync(dir)) return; // never archive over an already closed epic
  appendSection(up.history, shippedHistoryEntry(info, tickets, childProg, up.history));
  pruneDirectionEntry(up.direction, info);
  withLock(up.progress, () => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ["feature.json", "progress.json"]) {
      const from = path.join(cp.dir, f);
      if (fs.existsSync(from)) fs.renameSync(from, path.join(dir, f));
    }
    if (fs.existsSync(cp.tickets)) fs.renameSync(cp.tickets, path.join(dir, "tickets"));
    try { fs.rmSync(cp.dir, { recursive: true, force: true }); } catch { /* fully archived already */ }
    const col = readEpics(up);
    const entry = col.epics.find((e) => e.slug === epic.slug);
    if (entry) entry.state = "closed";
    const next = col.epics.find((e) => e.state === "pending");
    if (next) {
      next.state = "current";
      fs.mkdirSync(P(ctx, next.slug).tickets, { recursive: true }); // pending tickets are written by the agent
    }
    writeEpics(up, col);
    const cur = readJson(up.progress);
    const readme = readmeNeedsUpdate(ctx, info);
    const fresh = { gates: { G0: cur.gates?.G0, ...(cur.gates?.G2 ? { G2: cur.gates.G2 } : {}) }, updated: now() };
    const steps = [];
    if (readme) steps.push(`update ${readme} with what shipped: ${info.n} ${epicTitle(info.title)}`);
    if (next) steps.push(`approve the next epic (current ${next.n} ${next.title}, project ${next.slug}): /dt-approve-plan`);
    else steps.push("all epics done: the T2 project is complete");
    fresh.next = steps.join("; then ");
    writeJson(up.progress, fresh);
    if (!quiet) {
      console.log(`epic closed: ${info.n} ${epicTitle(info.title)}`);
      console.log(`  archived ${epic.slug} -> ${dir}`);
      console.log(`  history entry appended to ${up.history}; ${up.direction} pruned — commit both`);
      if (readme) console.log(`  ${readme} does not mention the shipped epic yet — update it`);
      console.log(next ? `next epic: ${next.n} ${next.title} (project ${next.slug}) — approve its pending plan with /dt-approve-plan` : "project complete: no future epics left in docs/direction.md");
    }
  });
}
function cmdEpic(ctx, slug) {
  const p = mustFeature(ctx, slug);
  const col = epicCollection(ctx, slug, { p });
  if (col) {
    const rows = col.epics.map((e) => `${e.state}: ${e.n} ${e.title} (project ${e.slug})`);
    if (flag("--json")) return console.log(JSON.stringify({ slug, epics: col.epics }, null, 2));
    return console.log(rows.join("\n"));
  }
  const info = epicInfo(p);
  const archivedDir = path.join(p.dir, "epics");
  const archived = fs.existsSync(archivedDir) ? fs.readdirSync(archivedDir).sort() : [];
  if (flag("--json")) return console.log(JSON.stringify({ slug, current: info?.n ? { n: info.n, title: info.title, remaining: info.remaining } : null, archived }, null, 2));
  if (!info) return console.log(`no ${p.direction}: write the future epics there (## <n>. <title>) and commit the file`);
  if (!info.n) return console.log(`no future epics in ${p.direction}: the T2 project is complete`);
  console.log([`current epic: ${info.n} ${info.title}`, `remaining: ${info.remaining - 1} more in ${p.direction}`, ...(archived.length ? [`archived: ${archived.join(", ")}`] : [])].join("\n"));
}

function cmdEpicClose(ctx, slug) {
  const p = mustFeature(ctx, slug);
  const tier = readJson(p.feature).tier || "T2";
  if (tier !== "T2") fail("epic close applies to T2 projects only");
  const name = opt("--epic");
  if (!name) fail('usage: dt.mjs epic <slug> close --epic "<n> <title>"');
  const col = epicCollection(ctx, slug, { p });
  if (col) {
    if (!col.current) return console.log("no current epic in the collection to close");
    const cp = P(ctx, col.current.slug);
    const childProg = readJson(cp.progress);
    const inFlight = Object.entries(childProg.tickets || {}).filter(([, t]) => ["in_progress", "review"].includes(t.status));
    if (inFlight.length) fail(`cannot close the epic: ticket${inFlight.length === 1 ? "" : "s"} ${inFlight.map(([id]) => id).join(", ")} still in flight — finish or close them first`);
    maybeCloseEpicCollection(ctx, slug, col.current);
    return;
  }
  const prog = readJson(p.progress, {});
  const inFlight = Object.entries(prog.tickets || {}).filter(([, t]) => ["in_progress", "review"].includes(t.status));
  if (inFlight.length) fail(`cannot close the epic: ticket${inFlight.length === 1 ? "" : "s"} ${inFlight.map(([id]) => id).join(", ")} still in flight — finish or close them first`);
  const dir = path.join(p.dir, "epics", name.trim().toLowerCase().replace(/[^\w\s-]+/g, "").replace(/\s+/g, "-"));
  if (fs.existsSync(dir)) fail(`${dir} already exists: archiving over a closed epic is not allowed`);
  if (!fs.existsSync(p.tickets) && !fs.existsSync(p.progress)) fail("nothing to archive: the current epic has no tickets or progress");
  if (DRY) return console.log(`(dry-run) would archive epic ${name} to ${dir} and start the next epic`);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(p.tickets)) fs.renameSync(p.tickets, path.join(dir, "tickets"));
  if (fs.existsSync(p.progress)) fs.renameSync(p.progress, path.join(dir, "progress.json"));
  const info = epicInfo(p);
  // The roadmap approval persists across epics; only the current epic's ticket state reset.
  const fresh = { gates: { G0: prog.gates?.G0, ...(prog.gates?.G2 ? { G2: prog.gates.G2 } : {}) }, updated: now() };
  fresh.next = info?.n ? `write the tickets for the next epic: ${info.n} ${info.title}` : "all epics done: the T2 project is complete";
  writeJson(p.progress, fresh);
  fs.mkdirSync(p.tickets, { recursive: true });
  notifyFeaturesWrite(ctx, slug, `dt: epic close ${slug}: ${name}`);
  console.log(`archived epic ${name} -> ${dir}`);
  console.log(info?.n ? `next epic: ${info.n} ${info.title} — write its tickets in ${p.tickets} (T1 format), commit any docs edits` : "project complete: no future epics left in docs/direction.md");
}

// What /dt-next-epic would record, prune and start next, without mutating anything. Fails when
// the current epic still has open tickets. closed is null once the epic is already archived
// (nothing left to record); next is the following roadmap entry to build, or null at the end.
// The roadmap's first entry must be the collection's current epic and its follower must be the
// first pending one; otherwise a close or promote would archive the wrong epic.
function validateCollectionRoadmap(ctx, slug, col) {
  const info = epicInfo(P(ctx, slug));
  if (!info?.n) fail("no future epics in docs/direction.md: the T2 collection is already complete");
  if (!col.current) fail("the T2 collection has no current epic");
  const cur = col.current;
  if (cur.n !== info.n || epicTitle(cur.title) !== epicTitle(info.title)) {
    fail(`docs/direction.md leads with ${info.n} ${info.title}, but the collection's current epic is ${cur.n} ${cur.title} (project ${cur.slug}) — align epics.json and the roadmap first`);
  }
  const next = info.next;
  const pending = col.pending[0];
  if (next ? (!pending || pending.n !== next.n || epicTitle(pending.title) !== epicTitle(next.title)) : Boolean(pending)) {
    fail(`the collection manifest does not match the roadmap after epic ${info.n}: expected ${next ? `${next.n} ${next.title}` : "no pending epic"}${pending ? `, found ${pending.n} ${pending.title}` : ""}`);
  }
  return info;
}
// Collection preview for /dt-next-epic: the current epic closes from its own T1 project's tickets.
function epicCollectionClosingPreview(ctx, slug, col) {
  const info = validateCollectionRoadmap(ctx, slug, col);
  const prog = readJson(P(ctx, col.current.slug).progress);
  const tickets = loadTickets(ctx, col.current.slug);
  const open = tickets.filter((t) => prog.tickets[t.id]?.status !== "done");
  if (open.length) fail(`the current epic still has open ticket${open.length === 1 ? "" : "s"}: ${open.map((t) => t.id).join(", ")} — finish or close them first`);
  const next = tickets.length ? col.pending[0] : col.current;
  return {
    tier: "T2",
    closed: tickets.length ? { n: info.n, title: epicTitle(info.title), history: shippedHistoryEntry(info, tickets, prog, P(ctx, slug).history), readme: readmeNeedsUpdate(ctx, info) } : null,
    next: next ? { n: next.n, title: next.title, slug: next.slug } : null,
    complete: !next,
  };
}

export function epicClosePreview(ctx, slug) {
  const p = mustFeature(ctx, slug);
  const col = epicCollection(ctx, slug, { p });
  if (col) return epicCollectionClosingPreview(ctx, slug, col);
  const tier = readJson(p.feature).tier || "T2";
  if (tier !== "T2") fail("next-epic applies to T2 projects only");
  const info = epicInfo(p);
  if (!info) fail(`no ${p.direction}: write the future epics there (## <n>. <title>) and commit the file`);
  if (!info.n) fail("no future epics in docs/direction.md: the T2 project is already complete");
  const prog = loadProgress(ctx, slug);
  const tickets = loadTickets(ctx, slug);
  const open = tickets.filter((t) => prog.tickets[t.id]?.status !== "done");
  if (open.length) fail(`the current epic still has open ticket${open.length === 1 ? "" : "s"}: ${open.map((t) => t.id).join(", ")} — finish or close them first`);
  // The epic to record is the current roadmap entry; the epic to build next is its follower while
  // the current one is still open, or the first entry once it is archived (same as nextEpic).
  const build = (tickets.length ? info.next : info.n ? info : null);
  return {
    tier,
    // The history entry records the epic as actually implemented: one line per ticket with its
    // saved verification, the same text the close appends to docs/history.md.
    closed: tickets.length ? { n: info.n, title: info.title, history: shippedHistoryEntry(info, tickets, prog, p.history), readme: readmeNeedsUpdate(ctx, info) } : null,
    next: build ? { n: build.n, title: build.title } : null,
    complete: !build,
  };
}

// /dt-next-epic: the manual trigger for a finished epic. Closes the current epic when every ticket
// is done (the same archive as the automatic last-ticket close) and reports the next one.
// Epics already closed (or past the last one) are reported as-is without re-archiving.
// Returns { closed, next, complete } for the caller: closed is the archived epic (or null).
// opts.quiet suppresses CLI output for in-process (extension) calls.
export function nextEpic(ctx, slug, opts = {}) {
  const p = mustFeature(ctx, slug);
  const col = epicCollection(ctx, slug, { p });
  if (col) {
    if (!col.current) fail("the T2 collection has no current epic to close");
    const before = validateCollectionRoadmap(ctx, slug, col);
    const prog = readJson(P(ctx, col.current.slug).progress);
    const open = loadTickets(ctx, col.current.slug).filter((t) => prog.tickets[t.id]?.status !== "done");
    if (open.length) fail(`the current epic still has open ticket${open.length === 1 ? "" : "s"}: ${open.map((t) => t.id).join(", ")} — finish or close them first`);
    if (DRY) return { closed: null, next: col.pending[0] ? { n: col.pending[0].n, title: col.pending[0].title, slug: col.pending[0].slug } : null, complete: col.pending.length === 0 };
    const wasClosed = col.closed.length;
    maybeCloseEpicCollection(ctx, slug, col.current, opts.quiet);
    const after = epicCollection(ctx, slug);
    const closed = after.closed.length > wasClosed ? { n: before.n, title: epicTitle(before.title) } : null;
    const next = after.current;
    return { closed, next: next ? { n: next.n, title: next.title, slug: next.slug } : null, complete: !next };
  }
  const tier = readJson(p.feature).tier || "T2";
  if (tier !== "T2") fail("next-epic applies to T2 projects only");
  const before = epicInfo(p);
  if (!before) fail(`no ${p.direction}: write the future epics there (## <n>. <title>) and commit the file`);
  if (!before.n) fail("no future epics in docs/direction.md: the T2 project is already complete");
  const prog = loadProgress(ctx, slug);
  const tickets = loadTickets(ctx, slug);
  const open = tickets.filter((t) => prog.tickets[t.id]?.status !== "done");
  if (open.length) fail(`the current epic still has open ticket${open.length === 1 ? "" : "s"}: ${open.map((t) => t.id).join(", ")} — finish or close them first`);
  if (DRY) return { closed: null, next: { n: before.n, title: before.title }, complete: false };
  maybeCloseEpic(ctx, slug, tier, prog, opts.quiet); // archives only when tickets exist, are all done and not already archived
  const after = epicInfo(p);
  const closed = tickets.length > 0 && after?.n !== before.n && before.n ? { n: before.n, title: before.title } : null;
  return { closed, next: after?.n ? { n: after.n, title: after.title } : null, complete: !after?.n };
}

// A T0 task is a single local ticket, so its title stands alone; T1/T2 titles name the feature and ticket.
export const ticketPrTitle = (slug, t, tier = "T2") => tier === "T0" ? t.title : `${slug} ${t.id}: ${t.title}`;

function cmdPr(ctx, slug, id) {
  const plugins = getPlugins(ctx);
  const api = pluginApi();
  const bodyFile = opt("--body-file");
  let title, body, head = ctx.branch, t = null;
  if (!head) fail("detached HEAD: switch to the branch to open a PR for");
  let saved = null;
  {
    if (!id) fail("usage: dt.mjs pr <slug> <ID> --body-file FILE");
    const p = mustFeature(ctx, slug);
    t = findTicket(loadTickets(ctx, slug), id);
    saved = loadProgress(ctx, slug).tickets[t.id];
    assertClaim(saved, opt("--owner"));
    const want = saved?.branch || `ticket/${slug}-${t.id}`;
    if (head !== want) fail(`on ${head}, expected ${want}`);
    if (!bodyFile) fail("pr needs --body-file FILE: a short ## Description and ## Testing with unit tests + staging tests");
    const tier = readJson(p.feature).tier || "T2";
    const rawBody = fs.readFileSync(bodyFile, "utf8");
    const formatted = runHookFirst(plugins, "formatPr", { ctx, slug, ticket: t, saved, body: rawBody, tier, api });
    title = formatted?.title ?? ticketPrTitle(slug, t, tier);
    body = formatted?.body ?? rawBody;
  }
  const createArgs = collectHookArray(plugins, "prCreateArgs", { ctx, slug, ticket: t, saved, api });
  const isDraft = createArgs.includes("--draft");
  const record = (url) => {
    if (!t || !url) return;
    const pr = ghPr(ctx, url) || { ...parsePrRef(url), branch: head, base: ctx.main, state: isDraft ? "draft" : "open", checked: now() };
    updateProgress(ctx, slug, (prog) => {
      const e = ticketOf(prog, t.id);
      assertClaim(e, opt("--owner"));
      if (e.reopened && !e.prs.some((old) => old.number === pr.number)) delete e.reopened;
      upsert(e.prs, pr, "number");
      Object.assign(e, { status: e.status === "done" ? "done" : "review", next: `/dt-review ${slug} ${t.id}`, updated: now() });
    });
    notifyFeaturesWrite(ctx, slug, `dt: PR for ${slug} ticket ${t.id}`);
  };
  const existing = sh("gh", ["pr", "view", head, "--json", "url", "--jq", ".url"], { cwd: ctx.root, soft: true });
  const reopening = t && loadProgress(ctx, slug).tickets[t.id]?.reopened;
  const oldPr = existing && reopening ? ghPr(ctx, existing) : null;
  if (existing && (!reopening || !oldPr || !["merged", "closed"].includes(oldPr.state))) { record(existing); return console.log(`PR already open: ${existing}`); }
  run("git", ["push", "-u", "origin", head], { cwd: ctx.root });
  const tmp = path.join(os.tmpdir(), `dt-pr-${head.replace(/[^\w]+/g, "-")}.md`);
  fs.writeFileSync(tmp, body);
  const url = run("gh", ["pr", "create", "--base", ctx.main, "--head", head, "--title", title, "--body-file", tmp, ...createArgs], { cwd: ctx.root });
  record(url);
  console.log(`${isDraft ? "draft PR" : "PR"}: ${url || "(dry-run)"}`);
}

function cmdComment(ctx) {
  const bodyFile = opt("--body-file") || fail("comment needs --body-file FILE");
  const branch = opt("--branch", ctx.branch);
  if (!sh("gh", ["pr", "view", branch, "--json", "number", "--jq", ".number"], { cwd: ctx.root, soft: true })) return console.log(`no PR for ${branch}: findings stay in chat`);
  run("gh", ["pr", "comment", branch, "--body-file", bodyFile], { cwd: ctx.root });
  console.log(`posted review comment on the PR for ${branch}`);
}

// ---------- selftest (pure logic only; no git, no network) ----------
function selftest() {
  let bad = 0;
  const t = (name, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) bad++; };
  const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
  t("repo key ssh alias", repoKeyFromUrl("git@github-work:org/monorepo.git") === "org/monorepo");
  t("repo key https", repoKeyFromUrl("https://github.com/Witney-AI/app.git") === "Witney-AI/app");
  t("repo key ssh url", repoKeyFromUrl("ssh://git@github.com/org/repo") === "org/repo");
  t("repo key local path", repoKeyFromUrl("/tmp/x/y/origin.git") === "y/origin");
  const fm = parseFrontmatter('---\nid: "03"\ntitle: Add thing #12\nkind: AFK   # agent\nblocked_by: ["00", "02"]\ntouches: [a, b]\nunsafe_with: []\n---\nbody');
  t("frontmatter scalars", fm.data.id === "03" && fm.data.title === "Add thing #12" && fm.data.kind === "AFK");
  t("frontmatter lists", fm.data.blocked_by.join() === "00,02" && fm.data.touches.join() === "a,b" && fm.data.unsafe_with.length === 0 && fm.body === "\nbody");
  const tk = (id, blocked_by, touches, extra = {}) => ({ id, title: `t${id}`, kind: "AFK", blocked_by, touches, unsafe_with: [], verify: "service", file: "", ...extra });
  const tickets = [tk("00", [], ["core"]), tk("01", ["00"], ["api"]), tk("02", ["00"], ["api", "db"]), tk("03", ["00"], ["ui"], { unsafe_with: ["01"] }), tk("04", ["00"], ["ui"])];
  const prog = normalizeProgress({ gates: { G0: { state: "approved" }, G2: { state: "approved" } }, tickets: {
    0: { status: "done" }, "01": { status: "in_progress", next: "make it green" }, "02": { status: "review", prs: [{ number: 5, state: "merged", checked: "2025-10-31T10:00Z" }] } } });
  t("progress normalizes ids and defaults", prog.tickets["00"].status === "done" && Array.isArray(prog.tickets["01"].todo) && prog.blockers.length === 0);
  const compact = compactProgress({ ...prog, tickets: { ...prog.tickets, "04": { ...prog.tickets["01"], status: "todo", next: "", updated: "x" } } });
  t("progress compacts empty fields and idle tickets", !("04" in compact.tickets) && !("todo" in compact.tickets["01"]) && !("next" in compact) && compact.version === 1);
  const st = deriveStatuses(tickets, prog);
  t("status from progress", st["00"].status === "done" && st["01"].status === "in_progress" && st["02"].status === "review");
  t("merged PRs note", st["02"].note.startsWith("PRs merged"));
  t("status todo, unblocked", st["03"].status === "todo" && !st["03"].blocked);
  const st0 = deriveStatuses(tickets, normalizeProgress());
  t("blocked marker", st0["01"].blocked === true && st0["00"].blocked === false);
  t("pick lowest ready", pickReady(tickets, st0).id === "00");
  t("independent work stays ready with 2 in flight", pickReady(tickets, st).id === "04");
  const st1 = deriveStatuses(tickets, normalizeProgress({ tickets: { "00": { status: "done" }, "01": { status: "in_progress" } } }));
  t("skips module clash and unsafe pair", pickReady(tickets, st1).id === "04");
  t("explicit ticket with clash refused", throws(() => pickReady(tickets, st1, "2"), /touches api/));
  t("explicit ticket blocked refused", throws(() => pickReady(tickets, st0, "01"), /blocked by 00/));
  t("kanban header and cells", kanbanTable(tickets, st, { "01": "lane 1" }).split("\n")[0] === "| todo | in_progress | review | done |" && kanbanTable(tickets, st, { "01": "lane 1" }).includes("01 t01 · lane 1"));
  t("dag edges and classes", dagMermaid(tickets, st).includes("T00 --> T01") && dagMermaid(tickets, st).includes(":::done"));
  t("unsafe pairs (blocked pairs skipped)", pairs(tickets).join("\n") === "01+02: share api\n01+03: marked unsafe_with\n03+04: share ui" && pairs([tk("00", [], ["x"]), tk("01", ["00"], ["x"])]).length === 0);
  t("pr refs", parsePrRef("#12").number === 12 && parsePrRef("https://github.com/o/r/pull/34").url === "https://github.com/o/r/pull/34" && throws(() => parsePrRef("x"), /not a PR/));
  t("issue refs", parseIssue("OV-713").ref === "OV-713" && parseIssue("12").ref === "#12" && parseIssue("https://github.com/o/r/issues/5").ref === "#5"
    && parseIssue("OV-1=https://x.atlassian.net/browse/OV-1").url.endsWith("OV-1") && parseIssue("https://x.atlassian.net/browse/OV-2").ref === "OV-2");
  const base = { slug: "f", feature: { type: "web" }, tickets };
  t("phase follows the plan gate", phaseOf(normalizeProgress(), { tickets: [], st: {} }) === "planning"
    && phaseOf(normalizeProgress({ gates: { G2: { state: "pending" } } }), { tickets: [], st: {} }) === "planning: plan approval pending"
    && phaseOf(prog, { tickets, st }) === "build");
  t("no next command is inferred from the state", !("drift" in compactProgress(normalizeProgress({ ...prog, drift: { merges_since: 2 } }))));
  t("ago", ago("2025-10-31T10:00Z", Date.parse("2025-10-31T12:00Z")) === "2h ago" && ago("2025-10-31 11:30", Date.parse("2025-10-31T12:00Z")) === "30m ago" && ago("") === "never");
  const brief = renderBrief({ ...base, prog, st, phase: "build", next: "01: make it green", nowMs: Date.parse("2025-10-31T12:00Z") });
  t("brief shows board, in-flight tickets and next", brief.includes("1/5 done · in flight 2 (01 in_progress, 02 review)") && brief.includes("PRs: #5 merged (checked 2h ago)")
    && brief.includes("- **Next:** 01: make it green") && !brief.includes("Suggested from state") && brief.split("\n").length <= 12);
  console.log(bad ? `${bad} failing` : "all good");
  process.exit(bad ? 1 : 0);
}

// ---------- CLI ----------
const HELP = {
  "": {
    usage: "dt.mjs <command> [options]",
    description: "Dev-turbo workflow tools. Node 18+, zero dependencies.\nThe feature folder (feature.json, tickets/, progress.json) is the memory between sessions; T2 projects\nadditionally keep their epic roadmap in docs/direction.md and docs/history.md in the repo.",
    commands: [
      ["info", "Show repository configuration and context"],
      ["config", "Update repository configuration"],
      ["resume", "List features, or show a short brief of one"],
      ["progress", "Show or update a feature's current state"],
      ["migrate-progress", "Replace legacy ticket lanes with optional worktree paths"],
      ["migrate-features", "Move in-repo docs/features into the shared features folder"],
      ["status", "Show the feature board"],
      ["next", "Start a ready ticket in a worktree (T1/T2) or on the current branch (T0)"],
      ["gate", "Record a gate decision and its follow-up actions"],
      ["epic", "Show or close the current epic of a T2 project"],
      ["pr", "Open a ticket pull request"],
      ["comment", "Post review findings on a pull request"],
      ["selftest", "Test pure workflow logic without Git or network access"],
    ],
    notes: "Run dt.mjs <command> -h for command-specific help.\nEnvironment: DT_DIR (default: ~/.pi/agent/dt).\nWorkflow commands require a Git repository; GitHub actions require gh.",
  },
  info: {
    usage: "dt.mjs info [--json]",
    description: "Show repo key, root, main branch, features directory and checks.",
    options: [["--json", "Print the repository context as JSON"]],
  },
  config: {
    usage: 'dt.mjs config set checks "<cmd>"',
    description: "Remember the checks command for the current repository in DT_DIR/config.json.",
    commands: [["set", "Set a repository configuration value"]],
  },
  "config set": {
    usage: 'dt.mjs config set checks "<cmd>"',
    description: "Set a repository configuration value. Currently only checks is supported.",
    commands: [["checks <cmd>", "Save the checks command (quote commands containing spaces)"]],
  },
  "config set checks": {
    usage: 'dt.mjs config set checks "<cmd>"',
    description: "Save the checks command for the current repository. Use an empty string to clear it.",
  },
  resume: {
    usage: "dt.mjs resume [<slug>] [--json] [--prompt] [--no-gh]",
    description: "Without a slug: list this repository's features with their phase and next step.\nWith a slug: refresh PR states from GitHub, save them, and print a short brief.",
    options: [["--json", "Print machine-readable output (used by /dt-resume)"], ["--prompt", "Print the brief plus instructions for a fresh session"], ["--no-gh", "Skip refreshing PR states from GitHub"]],
  },
  progress: {
    usage: "dt.mjs progress <slug> [--ticket ID] [updates]",
    description: `Show (no updates) or update progress.json. Updates replace the old values: it holds the current state, not history.\nLists are replaced by repeating the flag; texts stay under ${MAX_TEXT} characters, lists under ${MAX_ITEMS} items.`,
    options: [
      ["--ticket ID", "Update this ticket instead of the feature"],
      ["--owner ID", "Session owner; required to update a claimed ticket"],
      ["--release-claim", "Release your claim after saving a handover (without --ticket: all your claims)"],
      ["--next TEXT", "The next concrete step"],
      ["--blocker TEXT", "A blocker (repeat; replaces the list)"],
      ["--no-blockers", "Clear the blockers"],
      ["--todo TEXT", "Remaining work (repeat; replaces the list)"],
      ["--no-todo", "Clear the todo list"],
      ["--verification TEXT", "Ticket: what was verified, and at which commit"],
      ["--status todo|in_progress|review|done", "Ticket: correct the status"],
      ["--branch NAME / --worktree PATH", "Ticket branch / optional absolute worktree path"],
      ["--pr NUMBER|URL", "Ticket: add or refresh a PR (repeatable)"],
      ["--remove-pr NUMBER|URL", "Ticket: forget a PR"],
      ["--issue REF[=URL]", "Add an issue: #12, a tracker key, or a URL (repeatable)"],
      ["--remove-issue REF", "Forget an issue"],
      ["--no-gh", "Do not look PRs up on GitHub"],
      ["--dry-run", "Print the result without saving"],
    ],
  },
  status: {
    usage: "dt.mjs status <slug> [--no-gh]",
    description: "Print phase, gates, kanban, dependencies and unsafe pairs. Refreshes PR states unless --no-gh.",
    options: [["--no-gh", "Skip refreshing PR states from GitHub"]],
  },
  next: {
    usage: "dt.mjs next <slug> --owner ID [--ticket ID] [--force|--override] [--check-only] [--dry-run]",
    description: "Pick a ready ticket by default. An explicit --override accepts all ticket-start policy warnings, including dependencies, shared touches, unsafe pairs, saved blockers, pending plans, ownership and checkout conflicts, or completed work. Invalid IDs/data, the progress lock and native Git errors are not bypassed.\nT1/T2: run in the current main checkout when it is free (main branch, clean, unclaimed, no active session); otherwise create a worktree from the main checkout and open pi there to resume.\nT0: stay on the current branch without Git changes or clean-tree checks; changes stay uncommitted.\nOn the ticket's branch already: print its saved state to resume from.",
    options: [["--ticket ID", "Select a specific ticket instead of the first ready ticket"], ["--owner ID", "Session ID claiming this ticket atomically before branching"], ["--force", "Explicit ticket only: take over a claim in its saved checkout; does not stop the old agent"], ["--override", "Explicit ticket only: accept all start warnings; takeover does not stop other agents and does not discard local files"], ["--check-only", "Read-only start preflight: no claims, state writes or Git changes"], ["--json", "With --check-only, print the ticket ID and complete warning list as JSON"], ["--no-fetch", "Do not fetch the main branch first"], ["--dry-run", "Print Git commands instead of running them"]],
  },
  gate: {
    usage: "dt.mjs gate <slug> <0|2|3> <approve|change|pending> [options]",
    description: "Record a gate decision in progress.json: G0 creates the project and approves its plan, G2 re-approves a revised plan, G3 closes a ticket.\nRecord pending before asking for a decision, so a new session knows a gate is waiting.\nTicket closure removes the ticket worktree.",
    options: [
      ["--note TEXT", "A short note kept with the gate"],
      ["--ticket ID", "Ticket being merged (required for G3)"],
      ["--tier T0|T1|T2", "Task tier (required for G0)"],
      ["--type web|device|service|cli|mixed", "Task type (required for G0)"],
      ["--dry-run", "Skip recording the gate and executing Git commands"],
    ],
    notes: "G0 and G2 approval need ticket files: exactly one for T0, at most 5 for T1, and at most 5 per epic for T2\n(which also needs docs/direction.md in the repo; a legacy spec.md is still accepted).\nDry-run is not fully read-only: G0 still initializes feature.json.",
  },
  epic: {
    usage: "dt.mjs epic <slug> [close] [--json] [--epic \"<n> <title>\"]",
    description: "T2 projects are a sequence of T1-sized epics. The current epic is the first entry of docs/direction.md in the repo;\nits tickets and progress live in the external feature folder. Without arguments, show the current epic and what remains.\nAn epic closes automatically when its last ticket passes gate 3: a generated docs/history.md section is appended, the built\nentry is pruned, tickets and progress are archived under epics/<n>-<title>/, and the repo README is checked for what shipped.\nClose stays available for manual recovery: archive the current epic under epics/<n>-<title>/ and report the next epic.",
    options: [["--json", "Print machine-readable output"], ["--epic \"<n> <title>\"", "Number and title of the epic being archived (required for close)"], ["--dry-run", "Print the archive move without running it"]],
  },
  pr: {
    usage: "dt.mjs pr <slug> <ID> --body-file FILE [--dry-run]",
    description: "Push the current branch and open a PR ready for review.\nTicket PRs require the saved branch (ticket/<slug>-<ID> for new T1/T2 tickets) and are recorded in progress.json.",
    options: [["--body-file FILE", "Short ## Description and ## Testing: unit tests + staging tests (required)"], ["--dry-run", "Print push/PR creation commands instead of running them"]],
  },
  comment: {
    usage: "dt.mjs comment --body-file FILE [--branch B] [--dry-run]",
    description: "Post review findings on a branch's PR. If no PR exists, findings stay in chat.",
    options: [["--body-file FILE", "File containing the review findings (required)"], ["--branch B", "PR branch (default: current branch)"], ["--dry-run", "Print the comment command instead of posting it"]],
  },
  "migrate-progress": {
    usage: "dt.mjs migrate-progress <slug> [--dry-run]",
    description: "Remove legacy ticket lane fields, retaining absolute worktree paths as worktree. Preserve claims, gates and all other saved state under the progress lock.",
  },
  "migrate-features": {
    usage: "dt.mjs migrate-features [<slug> ...] [--dry-run]",
    description: "Move feature folders from the retired in-repo docs/features into the shared features dir (~/.pi/agent/dt/features/<repo-key>/), which is the default location. Without a slug, migrates every feature folder found (feature.json present); moved folders become git deletions to commit when ready.",
    options: [["--dry-run", "Print the moves without running them"]],
  },
  selftest: {
    usage: "dt.mjs selftest",
    description: "Run pure-logic tests. No Git repository or network access required.",
  },
};

function buildHelp(plugins = []) {
  const merged = Object.fromEntries(Object.entries(HELP).map(([k, v]) => [k, { ...v, commands: v.commands ? [...v.commands] : undefined, options: v.options ? [...v.options] : undefined }]));
  for (const [name, def] of Object.entries(getPluginCommands(plugins))) {
    merged[""].commands.push([name, def.summary || def.description || "Plugin command"]);
    merged[name] = { usage: def.usage || `dt.mjs ${name}`, description: def.description || def.summary || "", options: def.options || [], notes: def.notes };
  }
  const progressExtra = collectHookArray(plugins, "progressHelpOptions");
  if (progressExtra.length) merged.progress.options.push(...progressExtra);
  const nextExtra = collectHookArray(plugins, "nextHelpOptions");
  if (nextExtra.length) merged.next.options.push(...nextExtra);
  return merged;
}

function showHelp(args, plugins = []) {
  const helpMap = buildHelp(plugins);
  const [cmd, sub, key] = args.filter((arg) => arg !== "-h" && arg !== "--help");
  let topic = cmd || "";
  if (cmd === "config" && sub === "set") topic += key === "checks" ? " set checks" : " set";
  const help = Object.hasOwn(helpMap, topic) ? helpMap[topic] : null;
  if (!help) { console.error(`dt: unknown command ${JSON.stringify(cmd)}. Run dt.mjs -h for help.`); process.exitCode = 2; return; }
  const lines = [`Usage: ${help.usage}`, "", help.description];
  if (help.commands) lines.push("", "Commands:", ...help.commands.map(([name, description]) => `  ${name.padEnd(20)} ${description}`));
  lines.push("", "Options:", ...(help.options || []).concat([["-h, --help", "Show this help and exit"]]).map(([name, description]) => `  ${name.padEnd(38)} ${description}`));
  if (help.notes) lines.push("", help.notes);
  console.log(lines.join("\n"));
}

async function loadHelpPlugins() {
  try {
    const config = loadConfig();
    const root = git(["rev-parse", "--show-toplevel"], { cwd: process.cwd(), soft: true });
    if (root) {
      const url = git(["remote", "get-url", "origin"], { cwd: root, soft: true }) || root;
      return await loadPluginsForRepo(repoKeyFromUrl(url), config, DT_DIR);
    }
    return await loadPluginsForSpecs(configuredPluginSpecs(config, ""), DT_DIR);
  } catch { return []; }
}

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = process.argv[1] && realpath(fileURLToPath(import.meta.url)) === realpath(process.argv[1]);
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  DRY = flag("--dry-run");
  (async () => {
    if (!cmd || flag("-h") || flag("--help")) showHelp(process.argv.slice(2), await loadHelpPlugins());
    else if (cmd === "selftest") selftest();
    else if (cmd.includes(" ")) { console.error(`dt: unknown command ${JSON.stringify(cmd)}. Run dt.mjs -h for help.`); process.exitCode = 2; }
    else {
      const builtIn = Object.hasOwn(HELP, cmd);
      if (!builtIn) {
        const root = git(["rev-parse", "--show-toplevel"], { cwd: process.cwd(), soft: true });
        if (!root) { console.error(`dt: unknown command ${JSON.stringify(cmd)}. Run dt.mjs -h for help.`); process.exitCode = 2; return; }
      }
      const ctx = await resolveRepoAsync();
      const pluginCmds = getPluginCommands(getPlugins(ctx));
      if (!builtIn && !Object.hasOwn(pluginCmds, cmd)) {
        console.error(`dt: unknown command ${JSON.stringify(cmd)}. Run dt.mjs -h for help.`);
        process.exitCode = 2;
        return;
      }
      const slug = rest[0] && !rest[0].startsWith("--") ? rest[0] : "";
      if (cmd === "info") cmdInfo(ctx);
      else if (cmd === "config") cmdConfig(ctx, rest);
      else if (cmd === "resume") cmdResume(ctx, slug);
      else if (cmd === "migrate-progress") cmdMigrateProgress(ctx, slug || fail("usage: dt.mjs migrate-progress <slug>"));
      else if (cmd === "migrate-features") cmdMigrateFeatures(ctx, rest.filter((a) => !a.startsWith("--")));
      else if (cmd === "progress") cmdProgress(ctx, slug || fail("usage: dt.mjs progress <slug> [--ticket ID] [updates]"));
      else if (cmd === "status") cmdStatus(ctx, slug || fail("usage: dt.mjs status <slug>"));
      else if (cmd === "next") cmdNext(ctx, slug || fail("usage: dt.mjs next <slug> [--ticket ID]"));
      else if (cmd === "gate") cmdGate(ctx, slug || fail("usage: dt.mjs gate <slug> <0|2|3> approve|change|pending"), rest[1], rest[2]);
      else if (cmd === "epic" && rest[1] === "close") cmdEpicClose(ctx, slug || fail("usage: dt.mjs epic <slug> close --epic \"<n> <title>\""));
      else if (cmd === "epic") cmdEpic(ctx, slug || fail("usage: dt.mjs epic <slug> [close]"));
      else if (cmd === "pr") cmdPr(ctx, slug || fail("usage: dt.mjs pr <slug> <ID> --body-file FILE"), rest[1]);
      else if (cmd === "comment") cmdComment(ctx);
      else await pluginCmds[cmd].run(ctx, rest, pluginApi());
    }
  })().catch((e) => {
    if (e instanceof Fail) { console.error(`dt: ${e.message}`); process.exit(1); }
    throw e;
  });
}
