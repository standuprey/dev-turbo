import assert from "node:assert/strict";
import { test } from "node:test";
import * as logic from "../dt.mjs";
import { laneOptions, chooseLane } from "../extensions/dt-session/lane-picker.mjs";

const repo = { root: "/lane1", lanes: ["/lane1", "/lane2"], branch: "main" };
const project = { slug: "demo" };
const tickets = ["00", "01", "02", "03", "04"].map((id) => ({ id, title: `Ticket ${id}`, touches: [id], blocked_by: id === "03" ? ["01"] : [], unsafe_with: [] }));
function fixture() {
  const prog = logic.normalizeProgress({ gates: { G1: { state: "approved" }, G2: { state: "approved" } }, tickets: {
    "00": { status: "done" },
    "01": { status: "in_progress", lane: "lane 2", claim: { owner: "other", checkout: "/lane2" } },
  } });
  const snapshot = { prog, tickets, st: logic.deriveStatuses(tickets, prog) };
  return { snapshot, repo };
}

test("picker orders available tickets first and labels locked/blocked tickets without mutating state", () => {
  const { snapshot } = fixture(), before = JSON.stringify(snapshot);
  const options = laneOptions(snapshot, repo, "here", logic);
  assert.deepEqual(options.map((o) => o.id), ["02", "04", "01", "03"]);
  assert.equal(options[0].selectable, true);
  assert.match(options[2].label, /LOCKED.*other.*\/lane2/);
  assert.equal(options[2].selectable, true);
  assert.equal(options[2].warning, true);
  assert.match(options[3].label, /BLOCKED.*blocked by 01/);
  assert.equal(JSON.stringify(snapshot), before);
});

test("released lane assignments do not lock and own claims can resume", () => {
  const f = fixture();
  delete f.snapshot.prog.tickets["01"].claim;
  assert.equal(laneOptions(f.snapshot, repo, "here", logic).find((o) => o.id === "01").state, "resume");
  f.snapshot.prog.tickets["01"].claim = { owner: "here", checkout: "/lane1" };
  const option = laneOptions(f.snapshot, repo, "here", logic).find((o) => o.id === "01");
  assert.equal(option.state, "resume");
  assert.equal(option.selectable, true);
});

test("picker respects gates, resource limits, saved blockers and current branch", () => {
  const f = fixture();
  f.snapshot.prog.gates.G2.state = "pending";
  assert.equal(laneOptions(f.snapshot, repo, "here", logic).find((o) => o.id === "02").warning, true);
  f.snapshot.prog.gates.G2.state = "approved";
  f.snapshot.prog.tickets["02"] = { status: "review" };
  f.snapshot.st = logic.deriveStatuses(tickets, f.snapshot.prog);
  assert.equal(laneOptions(f.snapshot, repo, "here", logic).find((o) => o.id === "04").state, "ready");
  f.snapshot.tickets = tickets.map((t) => t.id === "04" ? { ...t, touches: ["02"] } : t);
  assert.match(laneOptions(f.snapshot, repo, "here", logic).find((o) => o.id === "04").label, /BLOCKED.*touches 02/);
  f.snapshot.tickets = tickets.map((t) => t.id === "04" ? { ...t, unsafe_with: ["02"] } : t);
  assert.match(laneOptions(f.snapshot, repo, "here", logic).find((o) => o.id === "04").label, /BLOCKED.*unsafe to run with 02/);
  const g = fixture();
  g.snapshot.prog.tickets["04"] = { blockers: ["Human input"] };
  assert.match(laneOptions(g.snapshot, repo, "here", logic).find((o) => o.id === "04").label, /Human input/);
});

test("selecting ready or warning tickets returns an ID for confirmation; cancel and non-UI do not choose work", async () => {
  let selection = "ready", calls = 0;
  const notices = [];
  const ctx = { hasUI: true, sessionManager: { getSessionId: () => "here" }, ui: {
    notify: (message) => notices.push(message),
    select: async (title, labels) => {
      calls++;
      assert.equal(title, "Choose a ticket · demo");
      return selection === "cancel" ? undefined : labels.find((l) => l.includes(selection === "ready" ? "READY" : "LOCKED"));
    },
  } };
  const args = { project, ctx, loadSnapshot: async () => fixture(), logic };
  assert.equal(await chooseLane(args), "02");
  selection = "cancel";
  assert.equal(await chooseLane(args), null);
  selection = "locked";
  assert.equal(await chooseLane(args), "01");
  // Returning an ID is not a claim or override; confirmation follows in the input handler.
  ctx.hasUI = false;
  assert.equal(await chooseLane({ ...args, loadSnapshot() { throw new Error("must not load"); } }), null);
  assert.equal(calls, 3);
  assert.match(notices.at(-1), /non-interactive.*\/dt-lane <id>/);
});

test("only a worktree checkout on an active branch blocks other tickets; the main checkout keeps them selectable", () => {
  const f = fixture();
  f.snapshot.prog.tickets["00"] = { status: "in_progress", claim: { owner: "here", checkout: "/main", branch: "ticket/demo-00" } };
  f.snapshot.prog.tickets["01"] = { status: "todo", branch: "ticket/demo-01" };
  f.snapshot.st = logic.deriveStatuses(tickets, f.snapshot.prog);
  const main = { ...repo, root: "/main", branch: "ticket/demo-00", isWorktree: false };
  const lane = { ...repo, root: "/lane", branch: "ticket/demo-01", isWorktree: true };
  const fromMain = laneOptions(f.snapshot, main, "here", logic).find((o) => o.id === "01");
  assert.equal(fromMain.selectable, true, "the main checkout still spawns worktrees for other tickets");
  const fromLane = laneOptions(f.snapshot, lane, "here", logic).find((o) => o.id === "02");
  assert.equal(fromLane.warning, true);
  assert.match(fromLane.label, /use another lane/);
});
