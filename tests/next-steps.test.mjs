import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as logic from "../dt.mjs";
import { approvalPlan } from "../extensions/dt-session/gates.mjs";
import { renderStatus } from "../extensions/dt-status/status.mjs";

const project = { slug: "demo", tier: "T2", type: "service" };
function view(states, extra = {}) {
  const tickets = Object.keys(states).map((id) => ({ id, title: id, touches: [id], blocked_by: [], unsafe_with: [] }));
  const prog = logic.normalizeProgress({ gates: { G0: { state: "approved" }, G2: { state: "approved" } }, tickets: states, ...extra });
  return { project, branch: [], snapshot: { feature: project, phase: "build", tickets, prog, st: logic.deriveStatuses(tickets, prog) } };
}

test("the brief shows only the project header, gates and epic line", () => {
  const v = view({ "00": { status: "in_progress", claim: { owner: "session-1", checkout: "/repo", acquired: "2026-12-21T01:42Z" } } }, { next: "run /dt-resume demo then /dt-lane 00" });
  const epic = { n: 3, title: "System audio capture (monitor)", remaining: 3, history: [{ n: 9, title: "Offline render and stems (closed 2026-12-20)" }], future: [{ n: 4, title: "Frontend proof (new)" }] };
  const brief = logic.renderBrief({ slug: project.slug, ...v.snapshot, epic, next: "", nowMs: Date.parse("2026-12-21T02:00Z") });
  assert.deepEqual(brief.split("\n"), [
    "**demo** · T2 service · build · saved never",
    "- Gates: Plan ✅",
    "- Epic: 3 System audio capture (monitor) · 2 more in docs/direction.md",
  ]);
  assert.doesNotMatch(brief, /Board:|in flight|Claim:|History:|Future:|Next:|session-1/);
});

test("an in-flight ticket next step wins over a project handover", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-next-priority-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, project.slug);
  await mkdir(join(dir, "tickets"), { recursive: true });
  await writeFile(join(dir, "feature.json"), JSON.stringify(project));
  await writeFile(join(dir, "tickets/00.md"), '---\nid: "00"\ntitle: Build\n---\n');
  const v = view({ "00": { status: "in_progress", next: "write scenarios" } }, { next: "run /dt-resume demo then /dt-lane 00" });
  await writeFile(join(dir, "progress.json"), JSON.stringify(v.snapshot.prog));
  assert.equal(logic.readFeatureStatus({ featuresBase: base }, project.slug).next, "00: write scenarios");
});

test("readFeatureStatus reports only recorded next steps without rewriting progress", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-next-recorded-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, project.slug);
  await mkdir(join(dir, "tickets"), { recursive: true });
  await writeFile(join(dir, "feature.json"), JSON.stringify(project));
  for (const id of ["42", "53"]) await writeFile(join(dir, "tickets", `${id}.md`), `---\nid: "${id}"\ntitle: Ticket ${id}\nblocked_by: []\ntouches: [module${id}]\nunsafe_with: []\n---\n`);
  for (const next of ["", "/dt-lane demo 42", "finish the staging checks"]) {
    const v = view({ "42": { status: "in_progress", next }, "53": { status: "todo" } });
    const progress = JSON.stringify(v.snapshot.prog);
    await writeFile(join(dir, "progress.json"), progress);
    const snapshot = logic.readFeatureStatus({ featuresBase: base }, project.slug);
    // The state-derived review/lane routing is gone: exactly the recorded next comes back.
    const expected = next.startsWith("/") ? next : next ? `42: ${next}` : "";
    assert.equal(snapshot.next, expected);
    assert.equal(Object.hasOwn(snapshot, "suggested"), false);
    assert.equal(await readFile(join(dir, "progress.json"), "utf8"), progress);
  }
});

test("recorded ticket next steps are reported, prefixed by the ticket id when not a command", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-next-ticket-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, project.slug);
  await mkdir(join(dir, "tickets"), { recursive: true });
  await writeFile(join(dir, "feature.json"), JSON.stringify(project));
  await writeFile(join(dir, "tickets/42.md"), '---\nid: "42"\ntitle: Ticket 42\n---\n');
  await writeFile(join(dir, "tickets/53.md"), '---\nid: "53"\ntitle: Ticket 53\n---\n');
  const v = view({ "42": { status: "in_progress", next: "run the staging checks" }, "53": { status: "todo" } });
  const progress = JSON.stringify(v.snapshot.prog);
  await writeFile(join(dir, "progress.json"), progress);
  const snapshot = logic.readFeatureStatus({ featuresBase: base }, project.slug);
  assert.equal(snapshot.next, "42: run the staging checks");
  // A command-like ticket next is reported as-is.
  const v2 = view({ "42": { status: "in_progress", next: "/dt-review demo 42" }, "53": { status: "todo" } });
  await writeFile(join(dir, "progress.json"), JSON.stringify(v2.snapshot.prog));
  assert.equal(logic.readFeatureStatus({ featuresBase: base }, project.slug).next, "/dt-review demo 42");
});

test("resume and approval recognize a pending legacy T2 plan without rewriting progress", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-next-legacy-plan-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, project.slug);
  const spec = join(dir, "spec.md"), ticket = join(dir, "tickets", "00.md"), file = join(dir, "progress.json");
  await mkdir(join(dir, "tickets"), { recursive: true });
  await writeFile(join(dir, "feature.json"), JSON.stringify(project));
  await writeFile(spec, "Saved spec");
  await writeFile(ticket, '---\nid: "00"\ntitle: Build\n---\n');
  const gates = { G0: { state: "approved" }, G1: { state: "pending", note: "Saved architecture" } };
  const progress = { gates, next: "/dt-lane demo" };
  const read = () => logic.readFeatureStatus({ featuresBase: base }, project.slug);
  const save = (overrides = {}) => writeFile(file, JSON.stringify({ ...progress, ...overrides }));
  await save();
  const snapshot = read(), v = { project, snapshot };
  assert.equal(snapshot.phase, "planning: plan approval pending");
  // The plan gate keeps its approval flow, but only recorded next steps are reported.
  assert.equal(snapshot.next, "/dt-lane demo");
  assert.equal(Object.hasOwn(snapshot, "suggested"), false);
  assert.doesNotMatch(logic.renderBrief({ slug: project.slug, ...snapshot }), /Next:/);
  assert.equal(approvalPlan(v, "plan", []).id, 2);
  assert.equal(await readFile(file, "utf8"), JSON.stringify(progress));

  for (const state of ["pending", "approved", "changes"]) {
    const G2 = { state, note: "Explicit plan gate" };
    await save({ gates: { ...gates, G2 } });
    const current = read();
    assert.deepEqual(current.prog.gates.G2, G2);
    if (state === "pending") assert.equal(current.next, "/dt-lane demo");
  }
  await save({ gates: { ...gates, G1: { state: "approved" } } });
  assert.equal(read().prog.gates.G2, undefined, "architecture approval is not plan approval");
  await save();
  await rm(spec);
  assert.equal(read().prog.gates.G2, undefined);
  await writeFile(spec, "Saved spec");
  await rm(ticket);
  assert.equal(read().prog.gates.G2, undefined);
});

test("completion has no recorded next command", () => {
  for (const tier of ["T0", "T1", "T2"]) {
    const v = view({ "00": { status: "done" } });
    const p = { ...project, tier };
    const brief = logic.renderBrief({ slug: project.slug, ...v.snapshot, next: "" });
    assert.equal(brief.split("\n").length, 2);
    assert.doesNotMatch(brief, /Next:|none recorded/);
    assert.equal(renderStatus(p, v.snapshot, logic).split("\n").length, 2);
    assert.doesNotMatch(renderStatus(p, v.snapshot, logic), /drift/i);
  }
});

test("stale saved status commands are ignored without rewriting progress", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "dt-next-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, project.slug);
  await mkdir(join(dir, "tickets"), { recursive: true });
  await writeFile(join(dir, "feature.json"), JSON.stringify(project));
  await writeFile(join(dir, "tickets/00-ticket.md"), '---\nid: "00"\ntitle: Build\nkind: AFK\nblocked_by: []\ntouches: [module]\n---\n');
  for (const command of ["/dt-status", "/dt-status demo"]) {
    const v = view({ "00": { status: "in_progress", next: command } }, { next: command });
    const progress = JSON.stringify(v.snapshot.prog);
    await writeFile(join(dir, "progress.json"), progress);
    const snapshot = logic.readFeatureStatus({ featuresBase: base }, project.slug);
    assert.equal(snapshot.next, "", "a status call is not a next step and nothing is inferred");
    assert.doesNotMatch(logic.renderBrief({ slug: project.slug, ...snapshot }), /\/dt-status\b/);
    assert.doesNotMatch(renderStatus(project, snapshot, logic), /\/dt-status\b/);
    assert.equal(await readFile(join(dir, "progress.json"), "utf8"), progress);
  }
});

test("workflow prompts never send completed work back to status", async () => {
  for (const name of ["lane", "review", "revise"]) {
    const prompt = await readFile(new URL(`../prompts/dt-${name}.md`, import.meta.url), "utf8");
    assert.doesNotMatch(prompt, /\/dt-status\b(?! <id>)/);
  }
});