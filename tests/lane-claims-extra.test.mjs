import assert from "node:assert/strict";
import { test } from "node:test";
import * as logic from "../dt.mjs";

test("claims round-trip through compact state and release remains independent of ticket status", () => {
  const claim = { owner: "session", checkout: "/repo", acquired: "2026-11-06T12:00Z" };
  const prog = logic.normalizeProgress({ tickets: { "1": { status: "in_progress", claim } } });
  assert.deepEqual(logic.compactProgress(prog).tickets["01"].claim, claim);
  prog.tickets["01"].claim = null;
  const saved = logic.compactProgress(prog).tickets["01"];
  assert.equal(saved.status, "in_progress");
  assert.equal(saved.claim, undefined);
});
