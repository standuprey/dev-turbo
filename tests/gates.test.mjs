import assert from "node:assert/strict";
import { test } from "node:test";
import * as logic from "../dt.mjs";
import { SCOPE, closable, scopeProposal, pendingGates, approvalPlan, approvalCompletions, namedText } from "../extensions/dt-session/gates.mjs";
import { renderStatus } from "../extensions/dt-status/status.mjs";

const repo = { key: "org/repo", featuresBase: "/features" };
const project = { slug: "demo", tier: "T2", type: "service", key: repo.key, base: repo.featuresBase };
const ticket = { id: "00", title: "Skeleton", blocked_by: [], touches: [], unsafe_with: [] };
function view(gates = {}, ticketState = {}, tickets = [ticket]) {
	const prog = logic.normalizeProgress({ gates: { G0: { state: "approved" }, G2: { state: "approved", at: "2026-11-02T00:00Z" }, ...gates }, tickets: { "00": ticketState } });
	const st = logic.deriveStatuses(tickets, prog);
	const snapshot = { prog, tickets, st, feature: project, phase: "build", next: "Discuss scope changes", suggested: "/dt-lane demo next" };
	return { project, scope: null, branch: [], snapshot };
}

test("a plan proposal is saved in the session, scoped to the repo, not an approval", () => {
	const data = { ...project, note: "Build it" }, branch = [{ type: "custom", customType: SCOPE, data }];
	assert.deepEqual(scopeProposal(branch, repo), data);
	assert.equal(scopeProposal(branch, { ...repo, key: "other/repo" }), null);
	assert.equal(scopeProposal([...branch, { type: "custom", customType: SCOPE, data: null }], repo), null);
	assert.deepEqual(pendingGates({ scope: data }), ["plan"]);
	assert.equal(approvalPlan({ scope: data }, "plan", []).id, 0);
	assert.equal(approvalPlan({ scope: data }, "scope", []).name, "plan", "the old name still approves the plan");
	assert.throws(() => approvalPlan({ scope: data }, "plan", ["other-name"]), /Usage/);
	assert.throws(() => approvalPlan({ scope: { ...data, note: "--help" } }, "plan", []), /task summary/);
	assert.throws(() => approvalPlan({ scope: data, existingScope: true }, "plan", []), /already exists/);
});

test("legacy pending revisions still await their recorded approval", () => {
	const revised = view({ G2: { state: "pending", note: "new building block" } }, { status: "review", prs: [{ number: 1, state: "open" }] });
	assert.deepEqual(pendingGates(revised), ["plan"]);
	assert.equal(approvalPlan(revised, "plan", []).id, 2);
	assert.deepEqual(approvalCompletions(revised, "").map((i) => i.value), ["plan"]);
	assert.deepEqual(approvalCompletions(revised, "p").map((i) => i.value), ["plan"]);
	assert.deepEqual(approvalCompletions(revised, "0"), []);
	assert.throws(() => approvalPlan(view(), "plan", []), /No plan is awaiting/);
	assert.throws(() => approvalPlan(view(), "drift", []), /Usage/);
});

test("changed ticket content does not revoke an approved plan or add another approval step", () => {
	const v = view({}, { status: "done" }, [ticket, { ...ticket, id: "01", blocked_by: ["00"], title: "Original scope" }]);
	const approval = { ...v.snapshot.prog.gates.G2 };
	v.snapshot.tickets[1] = { ...v.snapshot.tickets[1], title: "Expanded scope", touches: ["new-module"] };
	v.snapshot.tickets.push({ ...ticket, id: "02", blocked_by: ["01"], touches: ["other-module"] });
	v.snapshot.st = logic.deriveStatuses(v.snapshot.tickets, v.snapshot.prog);
	assert.deepEqual(pendingGates(v), []);
	assert.deepEqual(approvalCompletions(v, ""), []);
	assert.deepEqual(v.snapshot.prog.gates.G2, approval, "content edits keep the original approval intact");
});

test("approvalPlan rejects tickets: /dt-approve-plan stays plan-only and /dt-check-merged inspects open tickets", () => {
	const saved = { status: "review", prs: [{ number: 123, state: "open" }] };
	for (const [name, args] of [["ticket", ["00"]], ["00", []], ["ticket", []]]) assert.throws(() => approvalPlan(view({}, saved), name, args), /\/dt-check-merged/);
	const tickets = [ticket, { ...ticket, id: "01" }, { ...ticket, id: "02" }];
	const v = view({}, saved, tickets);
	v.snapshot.prog.tickets["01"] = { ...v.snapshot.prog.tickets["01"], status: "done", prs: [{ number: 1 }] };
	assert.deepEqual(closable(v.snapshot).map((t) => t.id), ["00"]);
});

test("status tables report gates and merged state without suggesting commands", () => {
	const output = renderStatus(project, view().snapshot, logic);
	assert.ok(output.split("\n").every((line) => line.startsWith("|") && line.endsWith("|")));
	assert.match(output, /\| 🟢 ready \|/);
	assert.ok(!/drift|Architecture|Slices/i.test(output));
	assert.equal(namedText("Gate 1 pending, G3 and G2b"), "Plan pending, Ticket closure and ticket 00 acceptance");
});

test("status marks merged tickets as closure pending without suggesting commands", () => {
	const v = view({}, { status: "review", prs: [{ state: "merged" }, { state: "merged" }] });
	assert.match(renderStatus(project, v.snapshot, logic), /\/dt-check-merged|closure pending/);
	const pending = { status: "review", prs: [{ state: "merged" }], acceptance: { state: "pending" }, verification: "acceptance evidence" };
	assert.match(renderStatus(project, view({}, pending).snapshot, logic), /closure pending/);
});

test("gate 3 on a ticket without a saved PR warns that closure must use branch discovery", () => {
	assert.match(logic.unsavedPrWarning("demo", "00", { status: "review" }), /no saved PR/);
	assert.match(logic.unsavedPrWarning("demo", "00", { status: "todo" }), /ticket\/demo-00/);
	assert.match(logic.unsavedPrWarning("demo", "00", { status: "review", branch: "ticket/review-00" }), /ticket\/review-00/);
	assert.equal(logic.unsavedPrWarning("demo", "00", { status: "review", prs: [{ number: 1 }] }), "", "a recorded PR keeps the warning away");
});

test("T0/T1 projects approved before the plan gate keep their G0 approval", () => {
	const prog = logic.normalizeProgress({ gates: { G0: { state: "approved" } } });
	assert.equal(logic.legacyQuickPlan({ tier: "T0" }, prog).gates.G2.state, "approved");
	assert.equal(logic.legacyQuickPlan({ tier: "T2" }, logic.normalizeProgress({ gates: { G0: { state: "approved" } } })).gates.G2, undefined);
});
