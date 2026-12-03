# fix-pr: keep the PR title and description true after a comment fix

## Why

A comment fix can make the pull request's own text untrue. On PR 63020 the
title reads "…with trimmed dimensions"; if the admin chooses to keep all
dimensions, the push leaves a title that describes code that is gone. Nothing
in fix-pr looked at the title or the description.

## Goal

After a comment fix passes the gate, check the title and the description
against the code. When the fix made a statement untrue, propose corrected text,
show it to the admin next to the current text, and write it to the PR after
the push when the admin agrees.

## Non-goals

- No rewrite of a description that is still true, however it is worded.
- No check for a rebase-only job: a rebase changes no behaviour.
- No change to the work-item pipeline's `pr-message` step.

## Decisions (user, 2026-12-03)

- **A2:** the title may be updated as well as the description.
- **B1:** the admin approves the new text, through a tick box in the held
  overlay. Nothing is written without the tick.

## Approaches

1. **Propose at hold time, apply after the push (chosen).** One call when a
   round ends green. The proposal is part of the review, so the admin reads it
   with the diff. Approve carries the tick; the write runs after the push.
2. **Generate after approve.** No call for jobs that are abandoned, but the
   admin would approve text they have not seen. Rejected: that is B2.
3. **Let the fixer write it.** A session that just made the fix narrates the
   fix round into the description. `pr-message` exists for the same reason.

## Design

### DevOpsCoder

- `proposeDescription` (`src/prfix/pr-description.ts`, prompt
  `pr-description.md`) runs in `endCommentRun` when a gate ends green, before
  the hold. It reads the PR's current title and description from ADO, and gets
  the PR's whole diff and the fix diff in the prompt.
- The call has **no tools**. Its input is the prompt, and the title and
  description are author-written text.
- Model and effort are the `pr-message` step's. The spend is billed to
  `pr-description`. The call is skipped once the job's cost is over the cap.
- It is best-effort: any failure, a timeout (3 minutes) included, leaves no
  proposal and the job holds green as before. It is called directly, not as a
  pipeline stage, because a stage that timed out after the gate would be read
  as a failed round.
- The answer is `unchanged`, or a full new title and description plus one line
  saying what became untrue. The prompt demands a minimal edit that keeps the
  author's wording and structure.
- The proposal is stored in `commentFix.description` with the text it was
  based on. A new gate verdict clears it. The review shows it for a green head
  only (`review.description`).
- `POST /approve` takes `updateDescription: true`. `approvePrFix` stores the
  choice in the state.
- `update-description` runs after `reply-threads`, only when the push
  happened, the approver asked and a proposal exists. It reads the PR again:
  when the title or description changed since the proposal, it writes nothing
  (`skipped`). It never fails the job. The result is
  `outcome.descriptionUpdate`: `updated`, `skipped` or `failed`.
- A title over 400 characters or a description over 4000 is refused at
  proposal time (ADO would reject it), so nothing unusable is shown.
- `updatePullRequest` is a separate `PullRequestUpdater` interface, not part of
  `AdoClient`, so only this stage can rewrite a PR's text.
- `PRFIX_DESCRIPTION_CHECK=false` turns the check off.

### monitor-the-situation

- The held overlay shows "PR title and description" for a green hold with a
  proposal: the reason, then current and proposed text for each part that
  changes, and a tick box, ticked by default.
- **Approve** sends `updateDescription: true` only when the proposal is shown
  and the box is ticked. The server forwards only a literal `true`.
- The PR row says what became of a requested update.

### Accepted limits

- One extra call per green round.
- The description is replaced whole, so line endings follow the model's text.
- A proposal is made against the text read at hold time; an edit in between
  cancels the update rather than being merged.
