---
description: "After the last ticket of the current T2 epic merged: verify the automatically closed epic, commit the roadmap edits, update the repo README and start the next epic's tickets"
argument-hint: "<slug>"
---
The current epic of T2 feature "$1" just closed automatically: its last ticket passed gate 3. Run `node ~/.pi/agent/dt/dt.mjs info`, then `node ~/.pi/agent/dt/dt.mjs progress $1` and `node ~/.pi/agent/dt/dt.mjs epic $1` to see where the project stands. Epic rules are in `~/.pi/agent/prompts/dt-start.md`.

## Already done by dev-turbo
- A generated section was appended to `docs/history.md` (one line per ticket: id, title, verification).
- The built entry was pruned from `docs/direction.md`; the next epic is now its first entry.
- Tickets and progress were archived under the feature folder's `epics/<n>-<title>/`; the roadmap approval was kept.
- If the repo README does not mention what shipped (title match), that was recorded as the next step.
- In a T2 **collection** (the feature folder has `epics.json`): the closed epic's whole T1 project was archived
  (`epics/<n>-<title>/`), the next pending epic became current, and its project folder was created — pending its
  own plan approval. The next step records `approve the next epic ...: /dt-approve-plan`. Each later epic is a
  fresh T1 plan: start it with `/dt-start` using its manifest slug, write its tickets under
  `<features dir>/<current-slug>/tickets/` and let the user approve it.

## Your job
1. Verify the generated `docs/history.md` entry against the ticket outcomes and verifications; fix factual errors. Never rewrite or renumber earlier entries. No future-epic content goes into history: it is the decision trace of what shipped.
2. Commit `docs/direction.md` and `docs/history.md` in the main checkout.
3. When the recorded next step (or `epic $1`) flags the README: add the shipped epic to `README.md` (short, factual, one bullet or section; keep existing wording style) and commit it. If the README already covers it or the repo has no README, update the `next` step to drop the README item and say so.
4. Next epic: write its tickets in `$1`'s format (1-5, T1-sized, starting at 00) into `tickets/` and save `node ~/.pi/agent/dt/dt.mjs progress $1 --next "/dt-lane $1"`. In a collection, write them into the current epic's own T1 folder (`<features dir>/<slug>/tickets/`) and record the next step as approving that plan (`/dt-approve-plan`) — each later epic is approved like a T1.
   Project complete when `docs/direction.md` has no entries left — record that instead of writing tickets. No new approval gate: the plan was approved once.

## Reply
At most 8 lines: the closed epic (number, title, key facts), README update or "already mentioned", the next epic or "complete", and the tickets written. Do not write implementation code or run `dt.mjs gate ... approve`.