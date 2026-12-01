# fix-pr: fixing review comments from the dashboard — design

Date: 2026-12-01
Repos: DevOpsCoder (ADO client, fix-pr stages, worker, control API) and monitor-the-situation
(panel, routes)

## Intent

The dashboard PR fixer (Plans 15–17) rebases a PR, verifies it and waits for approval before
pushing. It never changes what the PR does. The owner wants the next step: the panel lists the
PR's open review comments, the admin says for each one whether it should be fixed and, when
useful, how, and DevOpsCoder makes the changes. This is "phase 2" of the PR-fixer idea, with one
change from the earlier sketch: a human decides per comment, the agent does not classify threads
on its own.

When the build or the tests are red after the fix, the job does not fail and it does not loop on
its own. It stops and waits. The admin reads the failure, optionally writes a hint, and presses
**Fix and run again** as many times as they like, or **Abandon**, which cleans everything up.
Automatic loops are what burned money on WI 82605 and WI 85004; here every further attempt is one
deliberate button press.

## Goals

- The PR fixer panel can show a PR's open comment threads, fetched live from ADO.
- Per thread the admin chooses **Fix** or **Skip** (default Skip) and may add a free-text
  instruction. Pressing **Fix PR** queues the job with those choices.
- The job checks out the PR head, fixes the chosen threads in one bot commit on top, then runs
  build + test once. It does **not** rebase: the fix is pushed as a plain fast-forward commit, so
  the developer's local branch stays valid and the reviewer sees only the fix as new.
- A **Rebase first** tick in the overlay (default off) makes the same job rebase and renumber
  before fixing, for a PR that is behind its target or has an object ID clash. Its push is then
  the lease force push fix-pr uses today.
- The job ends **held**, green or red. A held job offers:
  - **Approve** (green only): push, post the summary comment, reply on each chosen thread.
  - **Fix and run again** (green or red): optional instruction, one more fixer call, build + test
    again, held again.
  - **Abandon**: discard everything (IDs released, environment deleted, worktree removed).
- The review overlay shows what the fixer did per thread, the diff of the fix commits, the
  failure when red, and every round so far (instruction, result, cost).
- After the push, each chosen thread gets a reply saying what changed, or why the fixer declined.
  The thread's status is not touched: the reviewer resolves it.

## Non-goals

- No automatic thread classification (actionable / question / discussion). The admin chooses.
- No per-thread accept or drop at approval. Approval is all-or-nothing; a bad fix for one thread
  is corrected with **Fix and run again** and a better instruction.
- No "drop the comment fixes and push the rebase only" button. Later, if it is missed.
- No resolving, closing or reopening of threads by the agent.
- No phase 3 (failed PR pipelines).
- No thread selection from the `fix-pr` CLI. The CLI stays rebase-only and pushes directly.
- No change to the work-item pipeline. Its automatic revision and test-fix loops stay as they are.
- No change to a rebase-only dashboard job (no thread chosen): a red gate still ends it
  `verification-failed` with nothing held, and its gate still runs with the fix loop off.
- No cancel of a running job or round (as today).

## Anti-goals

- Nothing red is ever pushed. Approve on a red hold is refused.
- Nothing is pushed that the approver has not been shown. The approve precheck (worktree HEAD is
  the reviewed head, PR still active) stays, and the reviewed head now includes the fix commits.
- A developer push is never overwritten. Without a rebase the push is a plain, non-forced push,
  which the remote refuses when its head moved; with a rebase it still leases on the head read
  before the rebase. Either refusal ends the job `head-moved`, as does a round that finds the
  PR's remote head moved.
- A comments job without **Rebase first** never rewrites the PR's existing commits.
- No reply is posted on a thread before the push succeeded. A reply that says "fixed" about code
  that is not on the branch would be a lie.
- No automatic loop. One button press buys at most one fixer call and one gate run (plus, in the
  first run only, one automatic fix attempt; see The job).
- Comment text is written by whoever reviewed the PR. It must never be treated as instructions
  that outrank the admin's, and it must not be able to widen what the agent may do. The existing
  Bash allowlist and path-escape filter are the containment; the prompt frames thread text as data.
- A fix-pr job must not stall or break work-item processing (unchanged from Plan 17).

## Constraints

- The ADO client (`src/sdk/azure-devops-client.ts`) can create a PR thread but cannot list threads
  or reply on one. Both are added. `createReadOnlyAdoClient` must make the new write throw, as it
  does for the other writes.
- The control API body limit is 4 KB (`startControlServer`). Thread choices with instructions do
  not fit. The limit rises to 64 KB; an instruction is capped at 2000 characters and a queue
  request at 50 threads (400 beyond that).
- `/status` must not call ADO (it is polled). Threads are fetched only when the overlay opens.
  The panel button therefore reads **Comments**, without a count.
- `loadPrFixConfig` pins `maxTestFixAttempts` to 0 and `buildPrFixPipeline` pins it again. That
  stays true for rebase-only jobs.
- Approve/reject decisions live in memory and do not survive a restart. The same holds for a
  requested **Fix and run again**: after a restart the job is still held and the admin presses
  again.
- A held job keeps its worktree, state file and reserved Ninja IDs, as today. New: a red hold also
  keeps its environment.
- Cost is capped by `MAX_COST_USD_PER_WI`, counted across the whole job, all rounds included.
- The monitor gets no ADO token. It only forwards, and it shows thread text as plain text, never
  as HTML or rendered markdown.

## Approaches

Three choices were made in conversation.

**How comment fixing relates to the rebase**

1. *Always rebase, then fix comments.* First proposed, then dropped after the owner questioned it.
   A rebase rewrites every commit of the PR: it forces a push, invalidates the developer's local
   branch, makes ADO show the whole PR as changed since the last review, and brings the conflict
   resolver, Ninja and their refusals (`merge-commits`, `conflict-cap`, `id-collision`) into a job
   that only wants to change a few lines. What it buys, verifying against the current target, the
   ADO PR pipeline already does on the merge result.
2. *Comments job without a rebase, with an optional "Rebase first" tick.* Chosen. The gate answers
   the question that matters, "did the fix break the branch", on the branch's own base. The tick
   covers the PR that is behind or clashing in one run and one environment.
3. *Two separate jobs, never combined.* Rejected: a PR that needs both would cost two runs, two
   environments and two approvals.

**Granularity at approval**

1. *All-or-nothing: one fixer call for all chosen threads, one commit.* Chosen. Cheapest, and
   **Fix and run again** on a green hold covers the case where one thread's fix is wrong.
2. *Per thread: one call and one commit per thread, each droppable at approval.* Rejected: one LLM
   call per thread, and dropping a commit after verification needs a second gate run.

**What happens on a red gate**

1. *Manual loop: hold red, the admin triggers each further attempt, Abandon ends it.* Chosen by
   the owner.
2. *Automatic loop with a cap (as the work-item pipeline does).* Rejected for fix-pr: the admin is
   present and can give a hint that an automatic attempt cannot guess.
3. *Fail on red (as rebase-only jobs do).* Rejected: it throws away a comment fix that may be one
   small correction from green.

## Design

### DevOpsCoder

**ADO client.** Two calls are added to `AdoClient`:

- `listPullRequestThreads(repo, prId)` — `GET .../pullRequests/{id}/threads`. Returns every
  thread with: id, status, `isDeleted`, file path and line (from `threadContext`, right side
  preferred, absent for a general thread), and its comments (id, author display name, content,
  published date, comment type, `isDeleted`).
- `replyToPullRequestThread({ repo, prId, threadId, content })` —
  `POST .../threads/{threadId}/comments`, parented on the thread's first comment. It does not send
  a status, so the thread stays as it is.

An **open thread** is one whose status is `active` or `pending`, that is not deleted, and that has
at least one non-deleted comment of type text. System threads (votes, pushes, policy messages)
are never shown. DevOpsCoder's own summary threads are created closed, so they never appear.

**Control API** (`src/server/control.ts`):

- `GET /threads/<repo>/<prId>` → `{ threads: [{ threadId, file, line, status, comments:
  [{ author, content, at }] }] }`, open threads only, oldest first. A live ADO call; 502 with the
  error text when ADO fails; 404 when the PR is not in the catalog.
- `POST /queue` accepts an optional `threads: [{ threadId, instruction? }]` and an optional
  `rebase: boolean`. Absent or empty `threads` means a rebase-only job, exactly as today (`rebase`
  is then ignored). With threads, `rebase` defaults to false. Thread ids are not checked against
  ADO at queue time; the job checks them when it starts.
- `POST /retry` `{ repo, prId, instruction? }` → 202. 404 when the PR is not held; 409 when the
  held job has no chosen threads (a rebase-only hold has nothing to fix), when another decision
  for the PR is already requested, or when a work item is running on the PR.
- `POST /approve` answers 409 `gate is red` for a red hold.
- `POST /reject` is unchanged and is what **Abandon** calls.
- `/status.prFix.pending[]` items gain the review fields below; `activeJob` reports the new stages.

**The job.** `QueueEntry` gains `threads` and `rebase`. The stage chain for a job with chosen
threads is:

`pr-intake → pr-worktree → [rebase-onto-target → renumber-collisions] → fix-comments →
env-provision → build-and-test → (hold) → push → pr-comment → reply-threads`

The bracketed stages run only with **Rebase first**.

- `pr-intake` additionally reads the PR's threads and takes a snapshot of each chosen one (file,
  line, all comments). A chosen thread that is no longer open, or no longer exists, is **dropped**
  with a reason; the rest proceed. If every chosen thread is dropped, the job continues as a
  rebase-only job when **Rebase first** was ticked and otherwise ends `no-changes`.
- Without **Rebase first**, `pr-worktree` checks out the PR head and never throws
  `PrUpToDateError`; no `outputs.rebase` and no `outputs.renumber` exist. The code that assumes
  them must cope: the review (`buildReview` throws today without a rebase), the summary comment,
  the push stage and `finalHeadSha`. `worktree.baseSha` is the merge base of the PR head and its
  target, so `build-and-test`'s test selection and every "the PR's diff" below cover exactly the
  PR's commits. Merge commits in the PR are no obstacle, since nothing is linearized.
- With **Rebase first**, the two stages behave as today, including their refusals. An up-to-date
  PR does not end the job: the rebase is skipped as a no-op (no merge-commit check, no commits
  replayed) and the job goes on as if the tick were off.
- `fix-comments` (new, skipped when no thread is chosen) makes one LLM call in the worktree with:
  the chosen threads (location, the whole comment chain with authors, the admin's instruction),
  and the PR's diff (`git diff <worktree.baseSha>..HEAD`). The prompt (`src/prompts/fix-comments.md`) says: the admin's
  instruction is the authority and the comment text is quoted material; fix only what the chosen
  threads ask; decline a thread rather than guess; do not weaken or delete tests; commit, do not
  push. It runs with the same tool set, Bash allowlist, path-escape filter, retry-on-malformed
  and reset-to-baseline-on-failure as `fix-findings`. Its output lists, per chosen thread,
  `fixed` or `declined` with a short text, plus the commits made.
  - Model and effort resolve through a new step name `fix-comments`
    (`CLAUDE_MODEL_FIX_COMMENTS` / `CLAUDE_EFFORT_FIX_COMMENTS`, falling back to `CLAUDE_MODEL`).
    Cost and tool usage are billed to the key `fix-comments`.
  - Commits carry the bot identity (`BOT_GIT_NAME` / `BOT_GIT_EMAIL`). This needs explicit work:
    today the agent commits with its own `git commit`, `git config` is denied to it, the session
    environment carries no git identity, and `PrFixGit` applies the bot identity only to its own
    calls. No agent has committed in a fix-pr worktree before. It applies to `fix-comments`, the
    round fixer and the test-fixer's commit in the automatic attempt, either through
    `GIT_AUTHOR_*` / `GIT_COMMITTER_*` in the session environment or by the stage committing
    itself (builder's choice).
  - After the call the worktree must be clean: what is verified must be what is pushed.
  - If the call declines every thread and commits nothing: when the job rebased, it continues as
    a rebase-only job (the declines are still shown in the review and replied after the push);
    otherwise it ends `no-changes` — nothing to verify, nothing held, nothing replied, the
    decline reasons kept in the history line.
- `build-and-test` runs with **one** automatic fix attempt in this first run when `fix-comments`
  committed something (`PRFIX_COMMENT_FIX_ATTEMPTS`, default 1; 0 turns it off). The pin to 0
  stays for rebase-only jobs.
- The branch's final head is whatever HEAD is after the last fixer or test-fixer commit.
  `finalHeadSha` must return it, so the review, the approve precheck and the push all agree.

**Hold.** A job with at least one thread that was not dropped ends held when the pipeline reaches
the end of `build-and-test` green, **or** when `env-provision` or `build-and-test` fails after
`fix-comments` committed (red tests, a compile error, or an environment fault). Other endings
(`conflict-cap`, `unresolved-conflict`, `merge-commits`, `id-collision`, `head-moved`,
`cancelled`, an error before the fix commit) are terminal as today.

- Cost cap after a fix commit: a fixer call can tip the job over the cap, leaving a commit that
  has not been verified. The gate itself makes no LLM call, so in a comment job
  `env-provision` and `build-and-test` run even when the job is over the cap; only the automatic
  fix attempt is skipped. The job then holds with the gate's real verdict. A green result can be
  approved; a red one can only be abandoned, since every further round is refused at its
  precheck (or the operator raises `MAX_COST_USD_PER_WI`). `cost-cap` stays a terminal status for
  a cap crossed before the fix commit exists.
- Green hold: environment deleted, as today.
- Red hold: environment kept, so the next round skips the boot and the dependency installs. If it
  is gone by then (DemoPortal reclaims early), `env-provision` recreates it; the `envId`-scoped
  setup cache already handles that.
- The pending item's `expiresAt` restarts at each hold. Expiry abandons the job, red or green.

**Round ("Fix and run again").** Runs under the same one-at-a-time worker, ahead of queued jobs,
like approve. Steps:

1. Precheck: the held state exists; the PR is still `active`; its remote head is still the
   head read at intake (else the job ends `head-moved`, with the usual failure ending); the job's
   banked cost is under the cap (else the round is refused and the job stays held). The worktree
   is hard-reset and cleaned to the held head, so a round interrupted earlier leaves no residue.
2. Fixer call — skipped when the last gate failed for an environment reason (no coder-fixable
   row, no red test) **and** no instruction was given; then the round only re-runs the gate. The
   call gets: the admin's instruction for this round, the last gate failure (the same material
   `buildFixPrompt` gives the test-fixer), the chosen threads with what was done for each so far,
   and the current diff. Same prompt rules, containment and cost key as `fix-comments`. It may
   update a thread's `fixed`/`declined` entry.
3. `env-provision` (reuse or recreate) and `build-and-test` with **no** automatic fix attempt.
4. Hold again. A round whose fixer call fails or commits nothing resets to the previous head and
   leaves the previous verdict; a round that commits takes its verdict from its own gate.

The fixer in a round may change code outside the commented lines to get the gate green. That is
accepted: the approval diff shows it.

**What a held job records and shows.** `state.outputs.commentFix` holds the thread snapshots, the
dropped threads with reasons, and a list of rounds. Round 1 is the initial run. Each round:
number, time, who pressed, instruction, the fixer's summary, commits, per-thread results, gate
result (passed / compiled / skipped, and the failure text), cost of the round, and an error if
the round itself failed. `PrFixReview` gains:

- `verdict`: `green` or `red`.
- `threads`: per chosen thread — location, first comment (author, text), the admin's instruction,
  current result (`fixed` / `declined` / `dropped`) and its text.
- `rounds`: the list above.
- `fixDiff`: `git diff <head before fix-comments>..HEAD`, capped like `rangeDiff` (20 KB).
- The rebase fields (`preRebaseSha`, `targetSha`, `commitsReplayed`, `conflicts`, `renumbered`,
  `rangeDiff`) are absent for a job that did not rebase; the review then carries the PR head it
  started from instead.
- `failure`: when red — compiler error lines (`alErrorLines`) and failing tests with messages,
  capped.

All new fields are optional, so a rebase-only review is unchanged.

**Approve.** Refused on red. Otherwise the push, then `pr-comment`, then `reply-threads`. The
push depends on the job: without a rebase it is a plain push of HEAD to the PR's source branch,
with no force flag of any kind, so a moved remote head is refused by the remote and reported
`head-moved`; with a rebase it is today's `push-rebased` lease push. The summary comment for a job
without a rebase says nothing about rebasing. `reply-threads`: one reply per chosen thread that was not dropped. A `fixed` thread gets the
fixer's text and the short sha of the pushed head; a `declined` thread gets the reason. Each
reply is best-effort and logged, like `pr-comment`: a failed reply never turns a pushed branch
into a failed run. The summary comment also lists the fixed and declined threads. The final
status is `rebased` when the job rebased and a new `comments-fixed` (`ok`) when it did not; the
outcome carries the thread results either way, so the panel can show "rebased · 2 comments
fixed" or "2 comments fixed".

**Abandon.** The existing reject path. It already releases reserved IDs, deletes the environment
when the hold did not, and removes the worktree. History line `rejected`, with the rounds.

**Restart.** A round or approve killed by a restart is recorded as interrupted, as today. A job
interrupted during a round must remain held at its last completed round (its pending item, state
and worktree intact, the next action resetting the worktree to the held head) rather than being
cleaned up; `cleanupInterruptedPrFix` already leaves a held state alone, and the round must keep
the state recognisably held until it completes.

**Config.** New: `PRFIX_COMMENT_FIX_ATTEMPTS` (default 1), `CLAUDE_MODEL_FIX_COMMENTS`,
`CLAUDE_EFFORT_FIX_COMMENTS`, `FIX_COMMENTS_MAX_TURNS` (default: the coder's), and stage timeouts
for `fix-comments` and `reply-threads`. `PRFIX_APPROVAL_TTL_HOURS` now also covers red holds.

### monitor-the-situation

- **Routes** under `/api/coder`, gated by the existing `coder-fixpr` panel role:
  `GET threads/:prId`, the queue route passing `threads` through, and `retry`. Actions
  `coder-fixpr-queue` (now logging the chosen thread ids) and `coder-fixpr-retry` go to
  `actions.jsonl`. The monitor's own request-size limit for these routes must admit 64 KB.
- **Schema.** `CoderLink`'s zod schema gains the new review fields, all optional, so the monitor
  works against an older DevOpsCoder and the other way round.
- **Panel.** Each PR row gets a **Comments** button next to **Fix**. It opens an overlay:

  ```
  PR 61400 · open comments
  [x] Fix   PontoFeature.Codeunit.al:42    kj: "Use TryFunction here"
            how: [ wrap only the HTTP call, keep the error text      ]
  [ ] Skip  ExportSetup.Page.al:10         mh: "Why is this visible?"
  [x] Fix   (general)                      kj: "Missing permission set entry"
            how: [                                                    ]
  [ ] Rebase first                                 [Fix PR]  [Cancel]
  ```

  The whole comment chain of a thread is readable (expand). **Fix PR** is disabled until at least
  one thread is set to Fix. The existing **Fix** button on the row stays and queues the
  rebase-only job, as today.

- **Held overlay** (the existing Review overlay) for a job with threads additionally shows the
  verdict, the thread list with results, the fix diff, the failure when red, and the rounds:

  ```
  PR 61400 · held · RED                                     expires 14:20 tomorrow
  Threads
    fixed     PontoFeature.Codeunit.al:42   wrapped the HTTP call in a TryFunction
    declined  (general)                     permission set already has the entry
  Failure
    PontoFeature.Codeunit.al(48,9): error AL0118: The name 'Resp' does not exist
  Rounds
    1  rf 13:02  —                               red    $0.41
    2  rf 13:20  "declare Resp as HttpResponse"   red    $0.18
  Next instruction: [                                                   ]
                        [Fix and run again]   [Approve]   [Abandon]
  ```

  **Approve** is disabled while red. For a rebase-only hold the overlay is as today, with the
  discard button labelled **Reject**.
- **Chips.** The fixer's stage list gains `fix-comments` and `reply-threads`.

## Calls made by the designer (not decided by the owner)

- Threads load when the overlay opens; no count on the button.
- One fixer call and one commit for all chosen threads.
- One automatic fix attempt in the first run only; none in later rounds.
- A round after an environment fault with no instruction re-runs the gate without a fixer call.
- Red hold keeps the environment; green hold deletes it.
- The TTL restarts at each hold; a cost cap refuses a round but keeps the job held.
- A chosen thread that was closed before the run starts is dropped, not fixed.
- A thread the fixer declined gets a reply with the reason after the push; a skipped or dropped
  thread gets none.
- A job that did not rebase and where every thread is declined or dropped ends `no-changes`.
- A push without a rebase ends `comments-fixed`; with one, `rebased`.
- **Rebase first** on an up-to-date PR is a no-op, not an `up-to-date` ending.
- 64 KB body limit, 2000 characters per instruction, 50 threads per request.
- Over the cost cap, the LLM-free gate still runs after a fix commit, so the job holds with a
  real verdict instead of losing the paid fix.

## Left to the builder

- Whether `fix-comments` is built on `createFixFindingsStage` (its `buildPrompt` override plus a
  synthetic `outputs.reviewer`, as `final-review` does) or is its own stage sharing the helpers.
  The requirements above (containment, reset on failure, cost key, bot commits, clean worktree)
  hold either way.
- How the round is wired into `fixPr` / `concludeRun` and the worker's decision queue, provided
  the restart requirement and the one-action-at-a-time rule hold and are tested.
- Exact zod schemas, type names, file names and test layout, following the existing fix-pr code.
- The cap and format of `failure`, and how a thread's comment chain is trimmed in the prompt when
  it is very long.
- Plan split: DevOpsCoder first (usable through the control API), monitor second.
- Updating `CLAUDE.md`, the README's fix-pr section and the monitor's stage map.
