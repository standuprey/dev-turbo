---
description: Optionally edit the plan, or audit plan/ticket coverage in both directions without arguments
argument-hint: "[description of the change]"
---
Revise the plan of feature "$1". Requested change: ${@:2}

Run `node ~/.pi/agent/dt/dt.mjs info`, then read `docs/direction.md` and `docs/history.md` from the repository (T2; a legacy `<features dir>/$1/spec.md` is the fallback) and `node ~/.pi/agent/dt/dt.mjs progress $1`. Use ticket frontmatter to find affected tickets and read only the ticket bodies needed. Saved ticket IDs and statuses are authoritative. Ticket format, UI reference and spike rules are in `~/.pi/agent/prompts/dt-start.md`. Commit docs edits in the repo like any code.

## Mode
- **No tickets yet:** write them in `/dt-start`'s format (T2: the current epic is the first entry of `docs/direction.md`; when it changes, edit the roadmap too). Keep the existing approval.
- **A change is described:** say what the plan says now and which tickets it touches, ask only the questions you need (each with a recommendation), then edit.
- **No description:** audit coverage between the plan and tickets in both directions. T2: map each `docs/direction.md` epic outcome, decision and constraint to tickets or an explicit exclusion, and map each ticket outcome back to the plan; the current epic is the first roadmap entry. Check contradictions and dependency gaps; keep `docs/history.md` as the closed-epic decision trace (append, never edit history entries). Use the code only when needed to resolve a factual ambiguity or when I ask for code alignment. Do not silently weaken the plan to match code or invent behavior. Fix clear wording/path mismatches directly; ask only about real decisions. No findings: say so and stop.

## Editing
- Any ticket line limit counts net growth: `added lines - removed lines`, summed across all files in the full ticket diff against the merge base with its PR base branch. Never use `added lines + removed lines`, an absolute value or per-commit churn; replacements cancel and negative counts stay negative.
- T2: `docs/direction.md` says what and why; tickets say how. Update the roadmap only when epics, their outcomes, decisions or constraints change, or when plans for future epics change. Never add ticket lists, ownership, dependencies or landing order to the roadmap; never edit `docs/history.md` entries.

- Edit the affected tickets without rewriting unrelated ones; no changelog notes.
- **todo** tickets: edit freely. **in progress / review** tickets: clarify wording only; if scope must change, record `node ~/.pi/agent/dt/dt.mjs gate $1 3 change --ticket <id> --note "Scope changed: <one line>"`. **done or merged** tickets: never change; extra work becomes a new ticket with the next free ID.
- New tickets use `/dt-start`'s format (Outcome, Scope, Example, Out of scope, Done when). New and clarified tickets follow its concrete-language rules. UI tickets, including mixed UI/backend work, describe the page or route, visible UI elements, user actions and their visible results, using only routes and labels known from the code or agreed with the user. No Gherkin or change tables.
- Apply `/dt-start`'s UI reference requirements to new or updated UI tickets and backfills; reuse existing captures. Do not silently waive missing references.
- An example or reference added to an in-flight ticket must only clarify its existing behavior, not add requirements.
- Unsettled approach: add a bounded spike rather than guessing implementation, and block dependents on it. Preserve in-flight and completed ticket protections.
- T0 stays one ticket and T1 at most 5 tickets without a plan document; T2 stays at most 5 tickets per epic — for a bigger epic, ask before splitting or starting another epic and never change the tier yourself.

## Confirm decisions in chat
Ask only about genuinely unsettled decisions; a clear requested change does not need another confirmation. Do not ask for a separate `/dt-approve-plan` after revising an approved feature. Do not record a new G2 pending gate or call `dt_propose_plan`; work in flight continues. Do not silently clear an existing pending gate.

## Reply
When tickets remain, save `node ~/.pi/agent/dt/dt.mjs progress $1 --next "/dt-lane $1"`. At most 8 lines: what changed in the plan, changed or added tickets (id, title, reason), open decisions and the next command. `tickets/` is shared outside the repository; `docs/direction.md` and `docs/history.md` live in the repo — commit those changes. Do not write implementation code or run `dt.mjs gate ... approve`.
