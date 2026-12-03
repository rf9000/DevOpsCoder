# DevopsCoder

The fifth agent in our Azure DevOps automation suite, and the first that **writes** to the target repo and opens draft PRs. DevopsCoder picks up work items tagged `agent implement`, runs a full analyzer → coder/reviewer → test-author → draft-PR pipeline against a per-WI git worktree, then tears down the worktree on success.

The repo is at the **milestone-11 stage** (Plans 1-8, 10-11 done): full end-to-end pipeline with cost and safety rails, operationally observable, gated by real deploy-and-test verification. After the analyzer accepts a WI, the orchestrator provisions a per-WI git worktree off a fresh `origin/main`, then runs a `revisionLoop` whose round structure differs by round: **round 1** is `coder-plan → coder → verify → reviewer` (`coder-plan` is opt-in — it only runs when a planning model is configured, see `CLAUDE_MODEL_PLANNING` below); **round 2+** is `fix-findings → verify → reviewer` — a narrower step that fixes the reviewer's findings against the stored plan and diff instead of re-planning and re-writing from scratch. `verify` deploys and tests the round's diff on the WI's Business Central environment after every round (not just at the end), so the reviewer judges code that has actually compiled; an environment problem it can't fix (nothing deployable yet, a dead environment, a CLI fault) degrades to a logged skip rather than failing the round — `build-and-test` is still the authoritative gate before any PR. The reviewer itself is real: 6 axes — safety-correctness, performance, code-structure, naming-style, security, integration — each run as an independent Claude agent via `Promise.all`, findings aggregated and deduplicated, each axis carrying its own prior findings forward round to round. If the reviewer approves, the test-author writes tests, then the draft-PR creator pushes the branch and calls `ado.createPullRequest` to open a draft PR. On success, the worktree is torn down. On any failure path the worktree is intentionally left in place for inspection. The `code-review` label is not applied — that remains a human action.

Plan 6 adds safety rails: a per-WI cumulative cost cap (`MAX_COST_USD_PER_WI`), per-stage wall-clock timeouts (11 configurable `STAGE_TIMEOUT_MS_*` env vars), and mid-stage abort propagation via `AbortSignal` threaded through `PipelineContext`. Exceeding the cost cap or a stage timeout records a `terminalError`, posts a formatted WI comment, and adds the blocked tag. An external abort (SIGINT) sets `state.cancelled` instead — resumable, no blocked tag.

### Tag lifecycle

| Outcome | Trigger tag | Other tag |
|---------|-------------|-----------|
| Completed (draft PR opened) | removed | — |
| Analyzer rejected | removed | `need-input` (or `agent-blocked` past `MAX_REJECT_CYCLES`) |
| Terminal failure (any stage) | **removed** | `agent-blocked` |
| External abort (SIGINT) | kept | — (resumes next cycle) |
| Paused | kept | — |

A blocked WI is never retried automatically: the trigger tag comes off with the blocked tag on, because polling a still-tagged failed WI re-enters the pipeline every cycle and a re-entry that reaches the revision loop costs real money. To retry, re-add the trigger tag — the run resumes at the failed stage, so a config-level fix does not re-pay for the coder. For a clean run from the top, `reset-state <id>` first.

Plan 7 makes per-WI cost operationally visible: every non-skipped watcher outcome log line now ends with `(cost: $X.XX)`, so an operator tailing `docker compose logs -f` can see spend without opening state JSON. Ships with `docker-compose.example.yml` and a full `## VM Deployment (Docker)` section below.

Plan 8 adds per-WI tool usage to the same log lines: each non-skipped outcome also reports the tools the agents invoked, e.g. `WI 123: completed (cost: $0.42, tools: Edit×5, Bash×2)`. Usage is tallied per stage (the 6 reviewer axes are merged) and persisted in `state.outputs.toolUsage`.

Plan 10 adds the **verification gate**: a per-WI Business Central environment is created via `continia.exe` right after worktree setup (it boots while the coder works; environments are deleted when the WI's PR is completed or abandoned, see `DELETE_ENV_ON_PR_CLOSE`). After the test-author, a `build-and-test` stage deploys the apps this change actually needs (derived per WI from the changed files and the selected tests) and runs the test codeunits `TEST_SELECTION` picks — not the whole suite, which on a real AL repo is hundreds of sequential runs. Red compile or test results are fed back to a coder fix loop (up to `MAX_TEST_FIX_ATTEMPTS`); if still red, the pipeline fails with a WI comment listing the compile errors / failing tests and no PR is created. On green, the draft-PR description includes the environment link for manual testing. **Deployments must set `CONTINIA_API_TOKEN` (see `.env.example`) unless `SKIP_BUILD_TEST=true` (Plan 11) — config validation fails fast without it otherwise. `CONTINIA_APP_PATHS` is optional; leave it unset to let the deploy set be derived per work item.**

The BC version is derived per work item from the worktree's `app.json` `application`/`platform` fields: `env-provision` picks the lowest published DemoPortal profile that satisfies it, in the `CONTINIA_ENV_LOCALIZATION` localization. A mismatch fails at `env-provision`, before the revision loop spends anything.

Before deploying anything, `build-and-test` runs `continia deps install <envId> banking-<cc>` for the country app matching `CONTINIA_ENV_LOCALIZATION` (`base` → `banking-w1`). Since v29 only the country apps declare `Continia Finance`, so this is the only step that brings it onto the environment, and it must run before the deploy set's own dependency installs. The country app is deps-installed only — never compiled, symbol-downloaded or published.

### Where the money went

The watcher's outcome line reports the total; the line after it reports the split, so a spend spike can be read off `docker compose logs -f` without opening anything:

```
WI 77843: completed (cost: $17.36, tools: Bash×286, Edit×19, Grep×7)
WI 77843: spend — coder $8.21, reviewer $4.02 ×6, test-fixer $1.90, coder-plan $1.00, analyzer $0.13
```

Steps are the LLM call sites, not `Stage.name`s: the plan/write split bills to `coder-plan` / `coder`, each reviewer axis to `reviewer:<axis>`, the fixer nested inside `build-and-test` to `test-fixer`, and the PR-message call nested inside `draft-pr-creator` to `pr-message`. Lumping those under their stage is what makes a total unreadable — six reviewer axes and four fix rounds are exactly the spend worth seeing. On the log line, `prefix:sub` steps collapse to `prefix $sum ×N` so six near-identical reviewer entries do not crowd out everything else; the per-axis figures are kept in full in the WI log file and the ledger.

Each work item also gets **its own log file**, `logs/WI<id>.log` (`LOG_DIR`, bind-mounted in Docker). It collects every line the pipeline logged for that WI — including the per-call `agent: $0.2903 | 30 in / 4223 out | 16 turns | test-fixer (attempt 1 of 4)` lines — and appends a new `=== run <ts> ===` block on each cycle, so a resumed work item keeps the earlier cycle that banked most of its spend rather than losing it to the container's log rotation. Every run closes the file with a cost table:

```
=== outcome: completed · cost $17.3600 · 2026-09-01T07:56:40.000Z · PR !4821 https://... ===

| step | usd | calls | model | in / out | turns |
|---|---|---|---|---|---|
| coder | $8.2100 | 3 | claude-opus-5 | 412,033 / 38,120 | 96 |
| reviewer:security | $4.0200 | 1 | claude-sonnet-5 | 88,201 / 4,003 | 12 |
| test-fixer | $1.9000 | 4 | claude-sonnet-5 | 120,441 / 11,002 | 41 |
| **Total** | **$17.3600** | **14** | | | |

Tools: Bash×286, Edit×19, Grep×7
```

The same per-step breakdown — usd, calls, model and tokens — goes into the `COST_LOG_PATH` ledger, one JSONL record per finished WI, for totalling across runs. Log files and ledger are both best-effort: neither can fail a run, and dry runs write to neither.

### Pull request format

Draft PRs follow the team's PR house style, the same one the `fw-step4-pullRequest`
and `fw-create-pr` commands define for hand-made PRs — so a DevopsCoder PR reads
like any other:

- **Title and bullets** come from the **`pr-message` step**, a short read-only
  call nested in `draft-pr-creator` (`src/prompts/pr-message.md`, the automated
  port of `fw-step4-pullRequest`). It runs the same procedure the command does:
  read `git diff <base>..HEAD`, group the hunks by logical change, write one
  headline per group, then check the output against the command's validation
  list. Its context is the diff and nothing else — which is what keeps the
  description short. A stage asked to summarise its own work writes from memory
  of a long session instead, and the session leaks in ("Reviewer findings
  addressed: ...", "no compile check was possible").
- **Fallback chain** when that step is unwired or fails: the coder's own
  `prBullets`, then its prose `summary` plus the test-author's; the title falls
  back to the coder's `prTitle`, then the WI title (which states a request, not
  a change). Failures are logged and never lose a pushed branch.
- **Then** any non-blocking reviewer findings, then a `**Test Environment**`
  block — both added by the framework, not by any model.
- **Deliberately absent:** file-changed lists, per-stage agent narration, and
  any tool or agent attribution — all three are forbidden by those commands.
- **Test Environment** carries the environment name, URL, and the admin
  username/password read from `continia env users` at PR-creation time. Those
  credentials are short-lived DemoPortal sandbox logins and the PR description
  is where reviewers expect them; they are never written to a commit message,
  a work item comment, the state file, or a log line.

## Tech stack

- Bun (TypeScript)
- Zod for env validation and agent-output schemas
- `@anthropic-ai/claude-agent-sdk` for AI calls — `query()` wrapped in an injectable `AgentRunner` interface; production impl in `src/services/claude-agent-runner.ts` extracts JSON and validates against the per-stage Zod schema
- `bun:test` for tests
- Docker (`oven/bun:1`) for deployment

## Commands

| Command | Purpose |
|---------|---------|
| `bun install` | Install dependencies |
| `bun test` | Run the full test suite |
| `bun run typecheck` | TypeScript type checking |
| `bun run start` | Start the long-running watcher; polls every POLL_INTERVAL_MINUTES |
| `bun run once` | Run a single poll cycle and exit with the cycle stats as JSON |
| `bun run src/cli/index.ts run-wi <id>` | Process a single work item by ID |
| `bun run src/cli/index.ts reset-state <id>` | Delete `.state/{id}.json` + remove worktree + delete branch (`--keep-worktree` opt-out) |
| `bun run src/cli/index.ts debug-tags` | List work item IDs tagged TRIGGER_TAG |
| `bun run src/cli/index.ts debug-pr <id>` | Print the draft-PR record stored in state for a work item |
| `bun run src/cli/index.ts experiment --corpus <f> --variants <f>` | Replay corpus WIs under each model/effort variant and write a cost-vs-quality report — see [Model/effort experiments](#modeleffort-experiments) |
| `bun run src/cli/index.ts apply-suggestions --input <file> [--dry-run]` | Apply mutant-fixer's verified test fixes to a PR — see [apply-suggestions](#apply-suggestions) |
| `bun run src/cli/index.ts fix-pr <prId> [--dry-run] [--keep-env]` | Rebase a PR onto its target, verify it and lease-push it — see [fix-pr](#fix-pr) |

## apply-suggestions

mutant-fixer runs AI mutation testing on draft PRs and hands the verified high-confidence test fixes to this command. The input file and the JSON outcome are defined in mutant-fixer's [`docs/handover/devopscoder-apply-suggestions.md`](../mutant-fixer/docs/handover/devopscoder-apply-suggestions.md); change both together.

What it does:
- Creates a locked worktree at the PR head commit and applies the fixes in input order. A fix with a `patch` (unified git diff, paths relative to the input's `patchDirectory`; patches are cumulative) is applied with `git apply` and costs nothing. A fix without one, or whose patch does not apply, goes through the fix-findings agent with its own prompt (`src/prompts/apply-suggestions.md`).
- Makes exactly one commit per fix id, authored by `BOT_GIT_NAME` / `BOT_GIT_EMAIL`, with the message `test: <id> kill mutants <ids> (mutant-fixer run <runNo>)`. A fix the agent fails on or leaves unchanged is skipped (`skippedIds`).
- `pr` mode: force-pushes `mutant/pr-<id>-<sha7>` and opens a non-draft PR into the developer's branch with the PR creator as reviewer.
- `push` mode: pushes to the developer's branch with `--force-with-lease` against the head commit. Returns `error: "head-moved"` when the branch moved.
- `--dry-run`: applies and commits, but does not push or open a PR, and keeps the worktree for inspection.
- Each fix gets its own agent budget (the `fix-findings` stage timeout). A fix that times out, fails, or that the agent reports as `declined` is reset and skipped.
- On SIGTERM or SIGINT it stops, removes its worktree and reports `cancelled`.
- The last stdout line is the JSON outcome. Expected failures (`invalid-input: ...`, `head-moved`, `nothing-applied`, `cancelled`, `<stage>: <message>`) print `ok: false` and exit 0. A non-zero exit means a crash, such as a missing variable. Every outcome carries `costUsd`, the agent spend of the run (0 when no agent ran). The cost cap is DevOpsCoder's own `MAX_COST_USD_PER_WI` (default 20 USD), lowered to the input's optional `maxCostUsd` (the caller's ceiling). It is checked before each agent fix: once the spend is over it, no further agent starts and those fixes are skipped, but patch fixes still apply and the commits made so far are pushed. The outcome then has `ok: true` and `capReached: true`, and the stacked PR description names the skipped fixes.

Variables it needs: `AZURE_DEVOPS_PAT`, `AZURE_DEVOPS_ORG`, `AZURE_DEVOPS_PROJECT`, `TARGET_REPO_PATH`, `WORKTREE_BASE`, `BOT_GIT_NAME`, `BOT_GIT_EMAIL`. Optional: `STATE_DIR`, and `MAX_COST_USD_PER_WI` (default 20 USD for this command). It ignores `ADO_REPOSITORY_NAME`, which comes from the input, and forces `SKIP_BUILD_TEST` on: al-mutation already verified the fixes on a BC environment.

State goes to `STATE_DIR/suggestions/<prId>.json` and every run starts fresh. The command never runs `git worktree prune`, because the clone is shared with other containers whose worktree paths do not exist here. It removes only its own worktree.

## fix-pr

```
bun run src/cli/index.ts fix-pr <prId> [--dry-run] [--keep-env]
```

Rebases an active PR's source branch onto its target branch, verifies the result on DemoPortal, and pushes it back. Run it by hand, or start it from the monitor dashboard (see [From the dashboard](#from-the-dashboard)); the watcher never picks a PR on its own.

What it does:
- `pr-intake` reads the PR. It refuses one that is not active.
- `pr-worktree` creates a locked worktree at the PR head commit and applies the worktree overlay (`WORKTREE_OVERLAY_DIR`), as `worktree-setup` does, so `CONTINIA_RULESET` points at the team ruleset. It stops with `head-moved` if the remote branch is not at that commit, and with `up-to-date` if the branch already contains its target.
- `rebase-onto-target` runs `git rebase` onto the target (a rebase, never a merge). A branch that contains merge commits stops with `merge-commits` before the rebase starts, because a rebase would drop the merges; rebase it manually. Each conflicting commit gets one `rebase-resolver` agent call. The agent edits the conflicted files only. Before that call, a conflict no content edit can settle stops with `unresolved-conflict` and no agent call: a binary file, modify/delete, rename/delete or file/directory. After the call, the stage refuses leftover conflict markers (diff3 `|||||||` included), a conflicted file the agent left unchanged or deleted, and edits to files outside the conflict. Then it stages the files and continues the rebase. When the rebase is done, the worktree must hold nothing but the rebased commits (`git status` clean; overlay files are excluded), because that tree is what gets verified and only commits are pushed. Any failure aborts the rebase.
- `renumber-collisions` clears AL object ID collisions the rebase created: a PR object whose type and ID are now also declared by another object in the same app (typically one that reached the target while the PR was open). No LLM is involved. Only PR-introduced objects move; an object the target already had never does. It reads what the compiler sees: declarations and references inside `/* */` or `//` comments, and inside `#if` / `#elif` / `#else` blocks that are inactive for the app's `app.json` `preprocessorSymbols`, do not count (a condition is evaluated only as `X` or `not X`; any other expression counts as active), and a comment is never rewritten. A collision with no PR-introduced member is the target's own state and is skipped with an info line (`renumber-collisions: ignoring <type> <id> in <app> — no PR-introduced member`); verification catches a real one. For each one it asks Object ID Ninja for a new ID in the app's `idRanges` (when the app's `.objidconfig` names its ranges, Ninja is given a `rangeName`: the range holding the old ID first, then the others in file order, moving on when a range is exhausted), rewrites the declaration and every reference written as the object's type keyword followed by the ID (`codeunit 5`; `tabledata 5` for a table) in that file and in files the PR added to the same app, and commits all of it as one separate bot commit (`fix: renumber AL object IDs that collide with <target>`) on top of the rebased commits. It refuses with `id-collision`, before reserving anything, when a collision has more than one PR-introduced member; when a file it would rewrite mentions the ID as a bare number (`Codeunit::5`, `Codeunit.Run(5)`, `Record 5`, a plain `5`), since it cannot tell which object that means; when a file the PR modified (not added) in that app mentions the ID bare or with the object's type, since that may mean the existing object; or when a file the PR added or modified in any other app (`external/**` aside) mentions it bare or with the object's type, since other apps are never rewritten and that reference would silently keep pointing at the existing object (a permission set's `codeunit 5 = X`, a test's `Codeunit 5` variable). An app that declares the same type and ID itself is exempt from that last check, as its references mean its own object. The ID with another type keyword (`page 5`) is fine everywhere. It never guesses: an `id-collision` needs a manual renumber, and the failure comment lists each colliding group and its files. `PRFIX_RENUMBER_COLLISIONS=false` turns the stage off. Every ID Ninja reserves is released again (`ninja_unassignObjectId`, best-effort, a failure is only logged; if the Ninja server cannot start, it stops at once and logs every ID left reserved) when the run ends without a push: dry run, failure or cancel. A pushed run keeps them. An ID Ninja offered that the app already declares is never released, since unassigning it would free an ID in use; an ID rejected as outside the app's `idRanges` is released.
  - Ninja runs as an MCP server launched by `NINJA_MCP_COMMAND` (default `npx -y @vjeko.com/al-object-id-ninja-mcp@1.0.2`). The host needs `npx` (the Docker image has it) and outbound HTTPS to the Object ID Ninja backend. Each app needs its `.objidconfig` committed, since Ninja reads the app's pool and authorization from it. Its ranges must lie inside the app's `app.json` `idRanges`: an ID outside them is rejected and Ninja asked again, and after 5 rejected IDs the run fails with `ninja: no usable <type> ID for <file>`, naming the app's `idRanges` and the IDs Ninja offered.
- `env-provision` + `build-and-test` deploy and test the rebased branch, as in the main pipeline, but with no fix attempts. A red gate ends in `verification-failed` and nothing is pushed (a dashboard comment job holds instead, see [Fixing review comments](#fixing-review-comments)). On a compile failure the outcome's `error` and the failure comment carry up to 10 of alc's error lines, compiler (`error AL....`) and analyzer (`error AA....`, `AS`, `AW`, ...) alike. alc normally prints project-relative paths, which are kept; an absolute path loses its worktree root (and the app directory, when the CLI reports the row's `projectPath`). `SKIP_BUILD_TEST=true` skips both. Tests are selected from the PR's changes against the new base, by `TEST_SELECTION` (default `related`). **A PR whose changes select no test codeunit fails as `verification-failed`** ("no test codeunits selected"): nothing would have been verified. `TEST_SELECTION=all` runs every discovered codeunit instead, still capped by `CONTINIA_MAX_TEST_CODEUNITS`. Codeunits run sequentially, so on a large suite raise `STAGE_TIMEOUT_MS_BUILD_AND_TEST` as well.
- `push-rebased` pushes with `--force-with-lease` against the pre-rebase head. If someone pushed during the run, the push fails as `head-moved` and their commits are kept.
- `pr-comment` posts a summary on the PR: the conflicts and how each was resolved, any renumbered object IDs (`<type> <name>: <old> → <new>`), the test results and the commands developers need to update their local branch. It links the test environment only with `--keep-env`, since otherwise the environment is deleted when the run ends. Posting it is best-effort: a failure is logged and the run still reports `rebased`. A failed run posts a failure comment instead, except for `up-to-date` and `cancelled`.

Flags:
- `--dry-run`: rebases and verifies, but does not push or comment. It still deletes the environment it created.
- `--keep-env`: leave the DemoPortal environment (`wi-<prId>-pr-<prId>`) running. By default it is deleted at the end of every run.

Settings:

| Variable | Default | Meaning |
|---|---|---|
| `PRFIX_MAX_CONFLICT_COMMITS` | 3 | Stop with `conflict-cap` when more commits than this conflict |
| `PRFIX_MAX_CONFLICT_FILES` | 10 | Stop with `conflict-cap` when one commit conflicts in more files than this |
| `REBASE_RESOLVER_MAX_TURNS` | 40 | Turn limit of one resolver call |
| `CLAUDE_MODEL_REBASE_RESOLVER` | `CLAUDE_MODEL` | Resolver model |
| `CLAUDE_EFFORT_REBASE_RESOLVER` | `CLAUDE_EFFORT` | Resolver effort |
| `PRFIX_RENUMBER_COLLISIONS` | true | Run `renumber-collisions`; `false` skips it |
| `NINJA_MCP_COMMAND` | `npx -y @vjeko.com/al-object-id-ninja-mcp@1.0.2` | How to launch the Object ID Ninja MCP server, split on whitespace (`cmd /c` is prefixed on Windows) |
| `NINJA_CALL_TIMEOUT_MS` | 60000 | Timeout of one Ninja tool call |
| `NINJA_GIT_EMAIL` / `NINJA_GIT_NAME` | unset | Git identity the Ninja server reports to its backend, which authorizes by that email (`HTTP 403 USER_NOT_AUTHORIZED` otherwise). Unset: the server reads the target clone's git config (on the VM, the agents' `claude-agent@continia.local`). The email must be authorized for the app in Object ID Ninja. Only the Ninja child sees it; the clone is untouched |
| `STAGE_TIMEOUT_MS_RENUMBER_COLLISIONS` | max(300000, 10 × `NINJA_CALL_TIMEOUT_MS`) | Timeout of the whole `renumber-collisions` stage |
| `PRFIX_APPROVAL_TTL_HOURS` | 24 | Dashboard runs only: hours an approval may wait before it is rejected automatically |
| `PRFIX_COMMENT_FIX_ATTEMPTS` | 1 | Comment jobs only: automatic fix rounds after a red gate on the first run; `0` turns them off |
| `PRFIX_DESCRIPTION_CHECK` | true | Comment jobs only: after a green gate, check whether the PR's title and description still hold and propose new text. The admin sees it in the review; it is written after the push only when `POST /approve` carries `updateDescription: true`. One extra LLM call per green round, billed to `pr-description` |
| `FIX_COMMENTS_MAX_TURNS` | `CODER_MAX_TURNS` | Turn limit of one `fix-comments` call |
| `CLAUDE_MODEL_FIX_COMMENTS` | `CLAUDE_MODEL` | `fix-comments` model |
| `CLAUDE_EFFORT_FIX_COMMENTS` | `CLAUDE_EFFORT` | `fix-comments` effort |
| `STAGE_TIMEOUT_MS_FIX_COMMENTS` | 1800000 | Timeout of one `fix-comments` stage run |
| `STAGE_TIMEOUT_MS_REPLY_THREADS` | 120000 | Timeout of the `reply-threads` stage after an approved push |

It also needs `BOT_GIT_NAME` / `BOT_GIT_EMAIL` (the committer of the rebased commits) and the variables the main pipeline needs. `MAX_COST_USD_PER_WI` caps the run's spend.

The last stdout line is the JSON outcome. The exit code is 0 when `ok` is true and 1 otherwise:

```json
{
  "ok": true,
  "status": "rebased",
  "pullRequestId": 12345,
  "oldHead": "<PR head before the run, or null>",
  "newHead": "<head the branch ends at (renumber commit included), or null>",
  "conflicts": [{ "commit": "<sha>", "subject": "...", "files": ["..."], "summary": "...", "resolutions": [{ "path": "...", "resolution": "..." }] }],
  "renumbered": [{ "type": "codeunit", "name": "...", "file": "<repo-relative>", "app": "<app dir>", "oldId": 72918753, "newId": 72918790 }],
  "costUsd": 0.42,
  "error": null
}
```

`status` is one of `rebased`, `up-to-date` (both `ok`), `head-moved`, `conflict-cap`, `unresolved-conflict`, `merge-commits`, `id-collision`, `verification-failed`, `cost-cap`, `cancelled` or `error` (`error` then reads `<stage>: <message>`). Once the push has succeeded, the run reports `rebased` whatever happens afterwards (a failed comment, a timeout, a cancel), with a warning in the log, because the remote branch has already changed; no failure comment is posted then. State goes to `STATE_DIR/prfix/<prId>.json`, and every run starts fresh. The worktree is removed on success and kept on failure for inspection; the next run replaces it. SIGINT or SIGTERM stops the run and reports `cancelled`.

### From the dashboard

The monitor's Coder card has a **PR fixer** panel listing the repository's active PRs (re-read every 2 minutes and after each job). It is admin-only: the monitor shows it, and forwards its actions, only to views with the `coder-fixpr` panel. The watcher runs the jobs itself, one at a time, behind its control API (`CONTROL_PORT`):

1. **Fix** queues the PR. The job runs the same stages as the CLI, up to and including `build-and-test`, and stops before `push-rebased`. The PR head is read when the job starts, never at queue time. While it runs, the panel shows the current stage.
2. A failed, red or `up-to-date` run ends as it would from the CLI (failure comment, cleanup) and nothing waits. A green run ends **awaiting approval**: the environment is deleted, but the worktree, the state file and any reserved Ninja IDs are kept.
3. **Review** shows what would be pushed: old and new head, the conflicts with their resolutions and file diffs, renumbered IDs, test results, cost and the `git range-diff`.
4. **Approve** runs `push-rebased` and `pr-comment` from the saved state. The lease is still the head read before the rebase, so a developer push in the meantime ends `head-moved` and is never overwritten. **Reject** releases the reserved IDs and removes the worktree; nothing is pushed.

An approval left open for `PRFIX_APPROVAL_TTL_HOURS` (default 24) is rejected automatically (`rejectedBy: expired`), checked once per watcher cycle. Finished jobs go to `STATE_DIR/prfix/history.jsonl` (the newest 500), the queue and the pending approvals to `queue.json` and `pending.json` beside it; both survive a restart. A job running when the container stops is recorded as `interrupted (container restarted)` on the next start, and its environment and unpushed Ninja IDs are cleaned up then. SIGTERM cancels a running job, and the watcher waits for its cleanup before exiting, which is why the compose service sets `stop_grace_period: 2m`. Jobs wait, like work items, while DemoPortal sign-in is needed.

The panel is unavailable, with the reason shown, when the watcher runs as a dry run (`--dry-run`; a rehearsal must not push), with `SKIP_BUILD_TEST` (it would push an unverified rebase), or when the fix-pr configuration does not load (for example `BOT_GIT_NAME` missing). Work items run as usual in every case.

Running the CLI `fix-pr <prId>` on a PR that is awaiting approval overwrites its held state (`STATE_DIR/prfix/<prId>.json`): the dashboard's Approve then fails, and the held worktree and Ninja IDs are no longer tracked. Reject it on the dashboard first.

### Fixing review comments

A dashboard job can also fix PR comment threads. The CLI has no thread option; the routes below are on the control API (`CONTROL_PORT`) and answer 404 `PR fixer not configured` without a worker. A `repo` that is not the configured repository answers 400.

- `GET /threads/<repo>/<prId>` returns `{ "threads": [...] }`: the PR's open threads, oldest first. 404 when the PR is not an active PR, 502 when ADO cannot be read.
- `POST /queue` takes `{ "repo", "prId", "threads": [{ "threadId": 12, "instruction": "optional, up to 2000 chars" }], "rebase": false }` and answers `{ "queue": [...] }`. Up to 50 threads, each listed once. Without `threads` (absent or empty) it queues the rebase-only job. `rebase` defaults to false for a comment job: the fix is added as one bot commit on the PR head and pushed without force, so the diff stays readable. With `rebase: true` the rebase stages run first. 409 with the reason when it cannot queue: the PR fixer is unavailable (the reason itself, e.g. `DRY_RUN is set`), `PR list not loaded yet` (with the load error, if any), `already running`, `awaiting approval; approve or reject first`, `already queued`, `PR <id> is not an active PR`, or `a work item is running on this PR`.
- `POST /retry` takes `{ "repo", "prId", "instruction": "optional" }` and answers 202 `{ "ok": true }`. It runs one more fix round on a job that is held for approval, then holds it again. 404 `PR <id> is not awaiting approval`. 409 `nothing to fix: no chosen thread is open` (a rebase-only hold, or one whose every chosen thread was dropped at intake), `<approve|reject|retry> already requested`, `already running` (a round is running on that PR), or `a work item is running on this PR`.

What happens: the fixer edits the worktree, the pipeline commits (the agent never does), and the normal gate builds and tests the result. A green gate holds the job for approval with the environment deleted. A red gate holds it too, with the environment kept, **when a fix commit exists**. A red gate with no fix commit (a rebase where the fixer changed nothing) and a failure before any gate ran end the job as a rebase-only job would. One automatic round runs (`PRFIX_COMMENT_FIX_ATTEMPTS`) only after a red gate the fixer can act on (a compile or test failure, not an environment fault) while the spend is under `MAX_COST_USD_PER_WI`; then the admin can retry, with or without an instruction, or reject. A retry without an instruction re-runs only the gate when the last gate failed on the environment or the held fix was never verified (a round cut off by a restart). The fixer has no shell: it inspects with Read, Grep and Glob (the PR's diff is in its prompt) and edits with Edit and Write. It cannot build, test or run anything, because thread text is written by any reviewer and no textual command filter survived quoting. Its reads are confined to the worktree and the skills directory, with symlinks resolved, and its writes to the worktree. **Approve** works only on a green hold (409 `gate is red` otherwise); it pushes, then replies on each chosen thread with what became of it. A thread the fixer declined is replied to as declined. The fixer may not create or change `.claude/**`, `CLAUDE.md`, `CLAUDE.local.md`, `.mcp.json` or `.git`, and the pipeline checks the worktree's `.git` pointer before its own git calls. The job ends `comments-fixed` (pushed without a rebase), `rebased` (pushed with one) or `no-changes` (nothing to change); `no-changes` is `ok`.

## Layout

```
src/
  cli/             — CLI entry point
  config/          — Zod env schema + loader
  prfix/           — fix-pr: config, git, conflict resolver, stages, comments, runner
  pipeline/
    stage.ts       — Stage interface, PipelinePauseError, PipelineRejectError
    orchestrator.ts — runPipeline with pause + reject + terminal-error branches
    stages/        — concrete stages: analyzer, worktree-setup, env-provision, base-check, coder, reviewer, test-author, build-and-test, draft-pr-creator, worktree-teardown
    agent-stage.ts, revision-loop.ts — factories
  prompts/         — Claude system-prompt templates (analyzer.md, coder.md, test-author.md, test-fixer.md, pr-message.md, reviewer-shared.md, reviewers/*.md, draft-pr-description.md)
  sdk/             — Azure DevOps REST client
  services/        — Claude SDK wrapper, watcher, processor, pipeline-builder,
                     wi-context fetcher, skill-loader, skill-wiring, worktree-manager,
                     continia-cli
  state/           — Per-work-item PipelineStateStore
  types/           — Shared types
  utils/           — Logger, slugify, runPool, html helpers, bash-allowlist, path-escape-filter, al-test-discovery, git-auth
tests/             — mirrors src/ layout; integration/ for cross-cutting tests
docs/
  superpowers/plans/ — implementation plans (Plans 1–8, 10–11 done — milestone-11)
```

## Local setup

1. Copy `.env.example` to `.env` and fill in the Azure DevOps PAT, org, project, `ADO_REPOSITORY_NAME`, `TARGET_REPO_PATH` / `WORKTREE_BASE`, and `MAX_COST_USD_PER_WI` (required — no default; operator must consciously set this).
2. `bun install`
3. `bun test`

### Running the full pipeline locally (Windows)

The Docker image exists because the VM is Linux. Running against a local checkout
is faster to iterate on — no commit/push/`docker compose build` cycle per change —
and Bun loads `.env` automatically, so no wrapper script is needed:

```
bun run src/cli/index.ts reset-state <id>
bun run src/cli/index.ts run-wi <id>
```

A `.env` for this, on top of the values `## Local setup` already lists:

```dotenv
TARGET_REPO_PATH=C:\path\to\target-repo
WORKTREE_BASE=C:\path\without\spaces\.worktrees
CONTINIA_CLI_PATH=.tools\continia.exe
CONTINIA_API_TOKEN=<token>
```

**Three Docker settings must NOT be copied here.** Each is a Linux workaround, and
copying it breaks the local run:

| Setting | Locally | Why Docker sets it |
|---|---|---|
| `CLAUDE_CODE_EXECUTABLE_PATH` | leave unset | Bun's libc detection picks the `*-linux-x64-musl` build on the glibc image, so the SDK cannot find its native binary. Native Windows Claude Code resolves on its own — and leaving this unset is what makes the run use the locally authenticated session |
| `CONTINIA_AUTO_INSTALL_ALC` | leave unset | Docker forces `0` because the CLI's *Linux* alc auto-install is broken, and bind-mounts `/opt/al/bin` instead. On Windows the auto-install is the supported path; the first run is slow while it downloads alc |
| `CONTINIA_ALC_PATH` | leave unset | Only meaningful alongside that bind mount |

**Spaces in `TARGET_REPO_PATH` are safe** — `worktree-manager` and `continia-cli`
both spawn array-form (`Bun.spawn(['git', …])`), so no shell parses them. Keep
`WORKTREE_BASE` space-free anyway: the coder's own Bash commands run inside the
worktree and are the one layer that would have to quote them.

**A local run hits real systems.** `--dry-run` suppresses only the processor's
work-item comments and tag writes — it does not stop the pipeline creating a real
DemoPortal environment, pushing a branch, or opening a draft PR against the target
repo. Set `MAX_COST_USD_PER_WI` above any spend already banked in
`.state/<id>.json`, or the orchestrator's pre-stage gate wedges the work item
before the first stage runs.

## VM Deployment (Docker)

DevopsCoder ships into the same Azure VM as the read-only sibling agents under `~/teams/<team-name>/`. The deploy model is manual: clone this repo onto the VM, build the Docker image with `docker compose build`, and restart the service. OAuth credentials are bind-mounted from `~/.claude` on the VM host — the same mount the sibling agents already use, so re-authentication benefits all services at once. Use `docker-compose.example.yml` (in the root of this repo) as the starting point for your `docker-compose.yml`.

### Prerequisites

- SSH access to the VM
- A Claude Code team subscription (for OAuth authentication)
- Docker and docker-compose installed on the VM host

### Directory Structure

```
~/repos/                            # Shared repos, cloned once on the host
  <target-repo>/                    # MUST be :rw (not :ro — see Writable target repo gotcha)
  .worktrees/                       # Per-WI git worktrees (DevopsCoder-specific; siblings don't need this)
~/teams/                            # Per-team service deployments
  <team-name>/
    docker-compose.yml
    .env.devops-coder
    logs/                           # Bind-mounted to /app/logs — one WI<id>.log per work item
    DevOpsCoder/                    # This repo (cloned)
```

Per-work-item logs are a bind mount rather than a named volume like `.state`, because they exist to be read: `cat ~/teams/<team-name>/logs/WI77843.log` answers what a work item did and what each step of it cost, without `docker cp` or a running container.

### Initial Setup

1. SSH into the VM:
   ```bash
   ssh -i "vm-devops-automation_key.pem" azureuser@<VM_IP>
   ```

2. Clone the target repo to the shared repos directory:
   ```bash
   mkdir -p ~/repos
   git clone <target-repo-url> ~/repos/<target-repo>
   ```
   The origin URL does not need to embed a PAT — pushes and fetches authenticate per-invocation, see [Push auth](#push-auth) below.

3. Create the worktree base directory:
   ```bash
   mkdir ~/repos/.worktrees
   ```

4. Install Claude Code CLI on the **VM host** (not inside Docker):
   ```bash
   curl -fsSL https://claude.ai/install.sh | bash
   source ~/.bashrc
   ```

5. Authenticate Claude Code. The VM has no browser, so use the interactive REPL:
   ```bash
   claude
   ```
   Inside the REPL, type `/login`, copy the URL it shows and open it in your local browser, authorize, then paste the code back into the VM terminal. Exit with `/exit`.

6. Configure `.env.devops-coder` from `.env.example`. At minimum fill in `AZURE_DEVOPS_PAT`, `AZURE_DEVOPS_ORG`, `AZURE_DEVOPS_PROJECT`, `ADO_REPOSITORY_NAME`, `TARGET_REPO_PATH`, `WORKTREE_BASE`, and `MAX_COST_USD_PER_WI` — this last variable is **required with no default**; the pipeline will refuse to start without it. The verification gate additionally requires Continia CLI credentials: `CONTINIA_API_TOKEN`, or `CONTINIA_AUTH_METHOD=azure-ad` plus a one-time sign-in (see *Continia sign-in (Azure AD)* below) (not `CONTINIA_ENV_PROFILE_ID` — the profile is derived per work item from `app.json`, and not `CONTINIA_APP_PATHS` — that is derived per work item too) — or set `SKIP_BUILD_TEST=true` to skip `env-provision` + `build-and-test` entirely for a first smoke bring-up (see step 10 below).

**Continia sign-in (Azure AD).** To use an Azure AD account instead of an API token:

1. In `.env.devops-coder`, set `CONTINIA_AUTH_METHOD=azure-ad` and empty or remove `CONTINIA_API_TOKEN`.
2. Recreate the container: `docker compose up -d --build devops-coder`.
3. Sign in once: `docker compose exec -u claude devops-coder continia auth login`. Open the URL, enter the code, and sign in.
4. Check it: `docker compose exec -u claude devops-coder continia auth status`, then a read call such as `continia env profiles versions --json`.

The session lives in `~/.continia/auth.json`. The entrypoint links `/home/claude/.continia` to `/app/.state/continia`, so it survives rebuilds. Each container keeps its own sign-in unless they share that volume. New environments belong to the signed-in Azure AD user, not the token owner. After a long idle period or a password/policy change, `auth status` shows the session invalid and CLI calls fail with a hint to run `continia auth login` again.

7. Copy `docker-compose.example.yml` from this repo into `~/teams/<team-name>/docker-compose.yml` and replace the `<target-repo>` placeholder with the real repo name:
   ```bash
   cp ~/teams/<team-name>/DevOpsCoder/docker-compose.example.yml ~/teams/<team-name>/docker-compose.yml
   # then edit the file to set <target-repo>
   ```

8. Copy the Linux Continia CLI binary into the repo checkout on the VM, before `docker compose build` — `.tools/` is gitignored, so this file is never in the clone, and the Dockerfile's `COPY .tools/continia-linux /usr/local/bin/continia` step fails the build without it:
   ```bash
   cp <source>/continia-linux ~/teams/<team-name>/DevOpsCoder/.tools/continia-linux
   ```
   Get the binary from the Continia CLI release share, or copy it from `ADONewDirectCombuilder/.tools/` if that repo is already checked out on the VM.

9. Provide the AL compiler for the container. `docker-compose.example.yml` bind-mounts `${HOME}/tools/al/al-ext/extension/bin:/opt/al/bin:ro`, and the image sets `CONTINIA_ALC_PATH=/opt/al/bin/linux/alc` + `CONTINIA_AUTO_INSTALL_ALC=0` so the Continia CLI uses that mount instead of its own auto-install path (broken upstream — resolves the wrong target-framework dir and extracts `alc` with the wrong file mode). Install the AL Language VS Code extension somewhere on the VM host — or copy its `bin/` directory there — so `~/tools/al/al-ext/extension/bin/linux/alc` exists before starting the container.

10. Build and probe before starting the full service:
    ```bash
    cd ~/teams/<team-name>
    docker compose build --no-cache devops-coder
    docker compose run --rm --entrypoint /usr/local/bin/continia devops-coder env list --json
    docker compose run --rm --entrypoint node devops-coder --version
    docker compose run --rm --entrypoint /opt/al/bin/linux/alc devops-coder /? | head -2
    docker compose run --rm --entrypoint bun devops-coder run once
    ```
    `--entrypoint` is required for these probes — the image's entrypoint always execs the watcher. Each command should return in seconds; a failure here (broken CLI/token, missing node runtime, bad AL-compiler mount, or a config error caught by `bun run once`) surfaces immediately instead of after tens of minutes into a real verification pass. Before running these, confirm `oven/bun:1` is still Debian-bookworm-based (the copied `node:22-bookworm-slim` binaries need matching glibc) and that the dynamic `libicu[0-9]+` apt resolution in the `Dockerfile` actually finds a package on the current base image.

11. Start the service:
    ```bash
    docker compose up -d devops-coder
    ```
    Note: `deploy.resources.limits.memory` in `docker-compose.example.yml` is a Swarm-oriented compose key — verify your installed `docker compose` version actually enforces it outside Swarm mode before relying on the 2G cap under load.

### Environment Variables

See `.env.example` in this repo for the full annotated list. Key callouts:

| Variable | Required | Default | Notes |
|----------|----------|---------|-------|
| `MAX_COST_USD_PER_WI` | **yes** | **none** | Pipeline refuses to start without this; set it consciously |
| `CONTINIA_AUTH_METHOD` | no | `api-token` if a token is set, else `azure-ad` | How the Continia CLI authenticates. Set as `CONTINIA_AUTH_METHOD` on every CLI call and in every agent session; `azure-ad` uses the session from `continia auth login` and sends no token |
| `CONTROL_PORT` | no | unset | Port of the internal control API the monitor dashboard uses to start a DemoPortal sign-in (`GET /status`, `POST /signin`). No authentication: compose network only, never a `ports:` mapping. Unset or blank: no server |
| `CONTINIA_API_TOKEN` | **yes\*** | **none** | Forwarded into the spawned CLI and agent sessions in `api-token` mode only. Not needed with `CONTINIA_AUTH_METHOD=azure-ad` |
| `CONTINIA_ENV_PROFILE_ID` | no | **none** | Pins the DemoPortal profile, overriding derivation. Leave unset. |
| `CONTINIA_ENV_LOCALIZATION` | no | `base` | Localization of the derived profile (`base`, `dk`, `nl`, ...) |
| `CONTINIA_APP_PATHS` | no | derived | Pins the deploy set. Normally leave unset — build-and-test derives it per WI from the changed files plus the apps owning the selected tests, expanded over `app.json` dependencies and ordered dependency-first |
| `CONTINIA_CLI_PATH` | no | `.tools/continia.exe` | Relative → resolved against the worktree; set absolute if the target repo doesn't vendor the CLI |
| `CONTINIA_TEST_TIMEOUT_S` | no | 600 | Seconds passed as `--timeout` to each `continia test run` |
| `CONTINIA_ALC_PATH` | no | none | Read by the spawned Continia CLI itself (not validated by this service) — path to the AL compiler binary |
| `CONTINIA_AUTO_INSTALL_ALC` | no | none | Read by the spawned Continia CLI itself — set `0` to disable its auto-install path (broken upstream; Docker image bind-mounts `/opt/al/bin` instead) |
| `SKILLS_SOURCE_DIR` | no | none (Docker image sets `/app/.claude`) | Dir of orchestrator skills symlinked into each per-WI worktree's `.claude/`; target-repo skills win on name conflict |
| `CLAUDE_CODE_EXECUTABLE_PATH` | no | none (Docker image sets `/home/claude/.local/bin/claude`) | Forwarded to the Agent SDK as `pathToClaudeCodeExecutable`. Unset, the SDK probes for its own bundled native binary — under Bun on a glibc image it picks the `*-linux-x64-musl` package and fails |
| `SKIP_BUILD_TEST` | no | false | Skips `env-provision` + `build-and-test` entirely (6-stage chain instead of 8); when true the `CONTINIA_API_TOKEN` var marked `yes*` above becomes optional |
| `MAX_TEST_FIX_ATTEMPTS` | no | 2 | Coder fix attempts when deploy/tests are red |
| `TEST_SELECTION` | no | `related` | Which discovered test codeunits a round runs: `changed` (tests in files this run touched), `related` (those + tests referencing a changed AL object), `all`. Codeunits run strictly sequentially, so `all` on a real AL suite is hours and a guaranteed stage timeout |
| `COST_LOG_PATH` | no | `<STATE_DIR>/cost-ledger.jsonl` | Append-only JSONL spend log: one record per finished WI with `workItemId`, `outcome`, `costUsd`, `prId`, `prUrl`, and a per-step breakdown (usd, calls, model, tokens). Dry runs never write to it |
| `LOG_DIR` | no | `logs` | Directory holding one log file per work item, `WI<id>.log` — every line the pipeline logged for it, across cycles, closing with a per-step cost table. Bind-mount this in Docker. Dry runs never write to it |
| `CONTINIA_MAX_TEST_CODEUNITS` | no | 25 | Hard ceiling per round; 0 = unlimited. Dropped codeunits are logged as a WARNING — a capped green round does not mean everything passed |
| `CLAUDE_MODEL_PLANNING` | no | none | Model for both plan steps. **Setting it (or either var below) turns the plan-then-write split on**: the coder and test-author each get a read-only plan call on this model, then write on their own model. Unset → no plan step, single call per stage as before |
| `CLAUDE_MODEL_CODER_PLAN` | no | `CLAUDE_MODEL_PLANNING` | Overrides the planning model for the coder's plan step only |
| `CLAUDE_MODEL_TEST_AUTHOR_PLAN` | no | `CLAUDE_MODEL_PLANNING` | Overrides the planning model for the test-author's plan step only |
| `CLAUDE_MODEL_ANALYZER` | no | `CLAUDE_MODEL` | Readiness-gate call |
| `CLAUDE_MODEL_CODER` | no | `CLAUDE_MODEL` | The coder's write call (round 1 only, post-Plan 14 — see `CLAUDE_MODEL_FIX_FINDINGS`) |
| `CLAUDE_MODEL_FIX_FINDINGS` | no | `CLAUDE_MODEL` | Model for the fix-findings step (revision rounds 2+). This is the knob for spending more on fixing than on first-draft writing |
| `CLAUDE_MODEL_REVIEWER` | no | `CLAUDE_MODEL` | All 6 review axes. Multiplies by 6 — the single largest cost lever here |
| `CLAUDE_MODEL_TEST_AUTHOR` | no | `CLAUDE_MODEL` | The test-author's write call |
| `CLAUDE_MODEL_TEST_FIXER` | no | `CLAUDE_MODEL` | The build-and-test fix loop |
| `CLAUDE_MODEL_PR_MESSAGE` | no | `CLAUDE_MODEL` | The PR-message step nested in `draft-pr-creator`: reads the branch diff, writes the PR title and bullets. One short read-only call — a cheap model is usually right |
| `CLAUDE_MODEL_REVIEWER_<AXIS>` | no | `CLAUDE_MODEL_REVIEWER` | One reviewer axis only. `<AXIS>` is `SAFETY_CORRECTNESS`, `PERFORMANCE`, `CODE_STRUCTURE`, `NAMING_STYLE`, `SECURITY` or `INTEGRATION` |
| `CLAUDE_EFFORT` | no | SDK default (`high`) | Global reasoning effort: `low`, `medium`, `high`, `xhigh` or `max` |
| `CLAUDE_EFFORT_<STEP>` | no | `CLAUDE_EFFORT` | Per-step effort, same step names as the model vars (`ANALYZER`, `CODER_PLAN`, `CODER`, `FIX_FINDINGS`, `REVIEWER`, `TEST_AUTHOR_PLAN`, `TEST_AUTHOR`, `TEST_FIXER`, `PR_MESSAGE`). `CLAUDE_EFFORT_PLANNING` covers both plan steps, and `CLAUDE_EFFORT_REVIEWER_<AXIS>` covers one axis |
| `REFERENCE_SOURCE_DIRS` | no | — | Absolute directories, comma-separated, holding checkouts of apps the target repo depends on but does not contain (for example Core - Extension). The `fix-comments` agent may read them and is told where they are; it can never write them. Mount them read-only. Nothing refreshes them: pull on the host |
| `WORKTREE_OVERLAY_DIR` | no | — | Directory copied into every worktree, keeping relative paths. Comma-separated for several, applied in order. The `experiment` command also appends `config/worktree-overlay-experiment` and deploys with its `.cli-ruleset.experiment.json`. Use it for build files the repo doesn't track, such as `config/worktree-overlay/` with the Banking `.cli-ruleset.json`. Tracked files are refused, and copied paths are added to the clone's `info/exclude` |
| `FINAL_REVIEW` | no | true | Run one fresh six-axis review of the whole final diff before the draft PR, with one verified fix round for blocking/critical findings |
| `FINAL_REVIEW_MIN_LINES` | no | 300 | Smallest diff (insertions + deletions) that gets the final review. 0 reviews every WI |
| `STAGE_TIMEOUT_MS_FINAL_REVIEW` | no | reviewer + fix + 2 × build-and-test | Wall-clock budget for the `final-review` stage |
| `BASE_CHECK` | no | true | Before the coder runs, compile `BASE_CHECK_APP_PATHS` from the untouched base commit on the work item's environment, with no LLM call. If main does not compile, the work item stops with a comment showing the compiler output, and a retry starts from the new main. An environment fault skips the check and the run continues. Off under `SKIP_BUILD_TEST` |
| `BASE_CHECK_APP_PATHS` | no | `import,export,import-test,export-test,psp,base-application,base-application-test` | Apps the base check compiles. Their in-repo dependencies are added automatically. Blank disables the check |
| `STAGE_TIMEOUT_MS_BASE_CHECK` | no | 1800000 (30 min) | Wall-clock budget for the `base-check` stage: environment boot, dependency installs and one deploy per app |
| `DELETE_ENV_ON_PR_CLOSE` | no | true | Delete a WI's BC environment once its draft PR is completed or abandoned (checked after every poll cycle) |
| `CONTINIA_UNPUBLISH_DEPENDENTS` | no | true | Pass `--unpublish-dependents` to every deploy, so a changed signature never makes BC recompile a stale installed test app mid-publish |
| `CONTINIA_RULESET` | no | — | Path, relative to the worktree, passed to every `continia deploy` as `--ruleset`, e.g. `Banking Rulesets/.cli-ruleset.json` |
| `WORKTREE_BASE_REF` | no | `origin/main` | Ref or sha the worktree branches from. Set by the experiment harness. Leave unset in production |
| `REVIEWER_MAX_TURNS` | no | 50 | Turn budget for **each** reviewer axis, not the fan-out as a whole; raise it if a run fails with "Reached maximum number of turns" (cost multiplies by six) |
| `PLAN_MAX_TURNS` | no | 30 | Turn budget for a plan call (read-only work, so well below `CODER_MAX_TURNS`) |
| `FIX_FINDINGS_MAX_TURNS` | no | `CODER_MAX_TURNS` | Turn budget for the fix-findings step |
| `MAX_INLOOP_FIX_ATTEMPTS` | no | 1 | test-fixer calls the in-loop `verify` gate may make per revision round. Deliberately smaller than `MAX_TEST_FIX_ATTEMPTS`: this budget is paid once per revision round, on top of the final `build-and-test` gate's own |
| `STAGE_TIMEOUT_MS_PLAN` | no | 600000 (10 min) | Per plan call. Added to `revision-loop` (× `MAX_REVISIONS`) and `test-author` only when that stage has a plan model |
| `STAGE_TIMEOUT_MS_ENV_PROVISION` | no | 300000 (5 min) | |
| `STAGE_TIMEOUT_MS_VERIFY_PASS` | no | 900000 (15 min) | Per deploy+test pass; sizes the derived `STAGE_TIMEOUT_MS_BUILD_AND_TEST` default and, per round, the in-loop `verify` gate folded into `revision-loop` |
| `STAGE_TIMEOUT_MS_BUILD_AND_TEST` | no | derived (105 min) | `(MAX_TEST_FIX_ATTEMPTS+1) × VERIFY_PASS + MAX_TEST_FIX_ATTEMPTS × CODER` |
| `STAGE_TIMEOUT_MS_ANALYZER` | no | 300000 (5 min) | |
| `STAGE_TIMEOUT_MS_WORKTREE_SETUP` | no | 60000 (1 min) | |
| `STAGE_TIMEOUT_MS_CODER` | no | 1800000 (30 min) | Per revision iteration; sizes the revision-loop default. Also floors `STAGE_TIMEOUT_MS_FIX_FINDINGS` (the round 2+ producer budget) and the in-loop verify gate's per-round fix budget when those vars are unset — it keeps mattering after round 1 |
| `STAGE_TIMEOUT_MS_FIX_FINDINGS` | no | `STAGE_TIMEOUT_MS_CODER` | Wall-clock budget per fix-findings call (rounds 2+) |
| `STAGE_TIMEOUT_MS_REVIEWER` | no | 900000 (15 min) | Per revision iteration; sizes the revision-loop default |
| `STAGE_TIMEOUT_MS_REVISION_LOOP` | no | `MAX_REVISIONS × (PLAN? + max(CODER, FIX_FINDINGS) + IN-LOOP VERIFY + REVIEWER)` (135 min without a plan step or in-loop verify) | Wall-clock cap on the whole loop, now including the in-loop `verify` gate every round pays for (`(MAX_INLOOP_FIX_ATTEMPTS+1) × VERIFY_PASS + MAX_INLOOP_FIX_ATTEMPTS × CODER`, 0 when `SKIP_BUILD_TEST=true`). **Throughput note:** with the in-loop gate on, the derived default is `3 × (30 + 60 + 15)` = **315 min**, up from 135 — and at the default `CONCURRENCY=1` a single wedged work item can hold the only pipeline slot for over five hours before this timeout fires. Pin a smaller value here (or raise `CONCURRENCY`) if queue latency matters more than letting a slow loop finish |
| `STAGE_TIMEOUT_MS_TEST_AUTHOR` | no | 1200000 (20 min) | |
| `STAGE_TIMEOUT_MS_DRAFT_PR_CREATOR` | no | 600000 (10 min) | Push + the nested PR-message call + the ADO calls |
| `STAGE_TIMEOUT_MS_WORKTREE_TEARDOWN` | no | 60000 (1 min) | |
| `MAX_REVISIONS` | no | 3 | Max revision-loop iterations per WI (round 1 coder, rounds 2+ fix-findings, each followed by verify + reviewer) |
| `MAX_REJECT_CYCLES` | no | 3 | Max analyzer reject cycles before need-input lockout |
| `POLL_INTERVAL_MINUTES` | no | 5 | |
| `CONCURRENCY` | no | 1 | Max concurrent WI pipelines |

\* Required unless `SKIP_BUILD_TEST=true`, in which case these three are optional — see the `SKIP_BUILD_TEST` row above.

### Common Commands

Run these from `~/teams/<team-name>/`:

| Command | Description |
|---------|-------------|
| `docker compose logs -f devops-coder` | Follow live logs |
| `docker compose restart devops-coder` | Restart the service |
| `docker compose exec -u claude devops-coder bash` | Shell into the container |
| `docker compose exec -u claude devops-coder claude -p 'hello'` | Test Claude Code inside the container |
| `docker compose exec -u claude devops-coder bun run src/cli/index.ts reset-state <id>` | Clear state + worktree + branch for one WI |

**Use `-u claude` for operator commands.** `docker compose exec` defaults to root (the image keeps `USER root` so the entrypoint can chown mounts before dropping privileges), but everything the pipeline creates — the state files, the worktrees, the target-repo checkout — is owned by `claude`. Running `reset-state` as root makes its `git worktree remove` step fail, which leaves a stale state file and causes the next run to resume mid-pipeline instead of starting fresh. The image also sets `git config --system safe.directory '*'` so root-run git commands no longer abort with "detected dubious ownership", but `-u claude` remains the correct habit.
| `docker compose build --no-cache devops-coder && docker compose up -d devops-coder` | Full rebuild and restart |

### Deploying Service Changes

```bash
cd ~/teams/<team-name>/DevOpsCoder
git pull
cd ..
docker compose build --no-cache devops-coder
docker compose up -d devops-coder
```

Where mutant-fixer runs beside it (continia-banking), its image embeds a snapshot of this repo for
`apply-suggestions`. Deploy with `bash mutant-fixer/scripts/redeploy.sh` from the compose directory
instead: it rebuilds both services and restarts them once mutant-fixer runs no job.

### Deploying alongside read-only siblings

DevopsCoder is just an additional service block in the same `~/teams/<team-name>/docker-compose.yml` as the existing read-only agents (Investigate, CodeReviewer, etc.). They share the same `~/.claude` bind-mount for OAuth, so authenticating once on the host covers all services. Each service gets its own `.env.<service>` file and its own named state volume so there is no cross-service conflict.

### Push auth

Git pushes and fetches authenticate per-invocation with an
`http.extraHeader=Authorization: Basic base64(":"+AZURE_DEVOPS_PAT)` argument —
the PAT is never written to `.git/config`, so the target repo's origin URL
should be the plain `https://dev.azure.com/<org>/<project>/_git/<repo>` form.
A PAT embedded in the origin URL still works but is no longer needed; prefer
removing it (`git remote set-url origin <credential-free-url>`). Error
messages from failed git calls are PAT-redacted before they reach logs or
work-item comments.

### Writable target repo gotcha

Read-only sibling agents can mount `~/repos/<repo>:/repos/<repo>:ro`. DevopsCoder cannot — it must use `:rw`. When the pipeline provisions a per-WI worktree, `git worktree add` writes a pointer file into the parent repo's `.git/worktrees/` directory; a read-only mount causes that write to fail and the pipeline aborts at the worktree-setup stage.

The worktree base (`~/repos/.worktrees`) must also be `:rw` and must be backed by a persistent bind mount (not a tmpfs or anonymous volume) across container restarts. A WI paused mid-pipeline resumes against the existing worktree on the next poll cycle; if the mount is reset on restart, paused WIs fail to resume.

### Re-authenticating Claude Code

If the pipeline starts failing with "Claude Code process exited with code 1", the OAuth token may have expired. Re-authenticate on the VM host:

1. The Docker container's `claude` user takes ownership of `~/.claude/` via the bind mount, so first reclaim it:
   ```bash
   sudo chown -R azureuser:azureuser ~/.claude/
   ```

2. Launch Claude Code interactively and use `/login`:
   ```bash
   claude
   ```
   Inside the REPL, type `/login`, open the URL in your local browser, authorize, and paste the code back.

3. Exit the REPL (`/exit`) and restart the container:
   ```bash
   cd ~/teams/<team-name>
   docker compose restart devops-coder
   ```

The entrypoint runs `chown -R claude:claude /home/claude/.claude` inside the container on startup, so credentials remain accessible to both host and container.

### Troubleshooting

**"fatal: detected dubious ownership in repository at '/repos/...'"**
- You ran a git command as root via `docker compose exec` against a `claude`-owned repo. Add `-u claude`. Images built after the `safe.directory '*'` change do not hit this, but `reset-state` run as root on an older image fails at `git worktree remove` and leaves a stale state file — re-run it with `-u claude` and confirm with `docker compose exec -u claude devops-coder ls /app/.state/`.

**"Claude Code native binary not found at .../claude-agent-sdk-linux-x64-musl/claude"**
- The Agent SDK probed for its own bundled native binary and picked the musl build (Bun's libc detection on the glibc base image). Set `CLAUDE_CODE_EXECUTABLE_PATH=/home/claude/.local/bin/claude` — the image and `docker-compose.example.yml` both pin it, so this only bites an older image or a compose file that predates it. Verify with `docker compose exec devops-coder printenv CLAUDE_CODE_EXECUTABLE_PATH`.

**"Claude Code process exited with code 1" with no other details**
- Most likely an expired OAuth token. Re-authenticate on the VM host (see above).
- Run `docker compose exec devops-coder claude -p 'hello'` to test Claude Code directly inside the container.

**"--dangerously-skip-permissions cannot be used with root/sudo privileges"**
- The Agent SDK requires this flag, but Claude Code blocks it for root. The Dockerfile creates a non-root `claude` user and the entrypoint drops privileges before starting the app.

**"EACCES: permission denied, open" from the Agent SDK**
- Bind-mounted volumes retain host file ownership. The entrypoint runs `chown -R claude:claude` on mounted directories at startup.
- Also check that `HOME` is set correctly when using `su` — without a login shell, `HOME` stays as `/root`.

**Install script fails with a syntax error or installs silently fail**
- The Claude Code install script requires `bash`, not `sh`. Use `curl -fsSL https://claude.ai/install.sh | bash`.
- After install, `~/.local/bin` must be on `PATH` — run `source ~/.bashrc`.

**OAuth login doesn't accept input or times out on the VM**
- Use the interactive REPL instead of `claude auth login`: run `claude`, then type `/login` inside the REPL.
- If `~/.claude/` is owned by uid 1001 (the container's `claude` user), run `sudo chown -R azureuser:azureuser ~/.claude/` first.
- Open the auth URL in your local browser, authorize, and paste the code back into the VM terminal.

**`git push` fails or hangs, WI ends up with the blocked tag and a stage-timeout comment**
- Check that `AZURE_DEVOPS_PAT` is set and valid — pushes and fetches authenticate per-invocation via that PAT, not via the origin URL — see [Push auth](#push-auth) above.

**"git worktree add: cannot create directory ... permission denied"** / **"could not create leading directories of '.../.git': Permission denied"**
- The target repo or the worktree base is mounted `:ro`. Both must be `:rw` — see [Writable target repo gotcha](#writable-target-repo-gotcha) above.
- If both are `:rw`, it is host-uid ownership on the worktree base. The entrypoint chowns `$WORKTREE_BASE` explicitly at startup; an image built before that fix skips it, because the general `/repos/*/` chown loop does not match dot-directories like `.worktrees`. Rebuild, or fix it on the host: `sudo chown -R $(docker compose exec -T devops-coder id -u claude):$(docker compose exec -T devops-coder id -g claude) ~/repos/.worktrees`.

**Paused WI fails to resume after container restart**
- The worktree base mount (`~/repos/.worktrees`) is not persistent across restarts (e.g., it is an anonymous volume or tmpfs). Use a named bind mount so the directory survives restarts.

## Model/effort experiments

`experiment` replays real work items under several config variants and reports which variants are cheaper without being worse. It runs locally, so it uses your Claude Code subscription login. It removes `ANTHROPIC_API_KEY` from the environment unless you pass `--allow-api-key`.

```
cp experiments/corpus.example.json experiments/corpus.json      # WI ids + base shas
cp experiments/variants.example.json experiments/variants.json  # env overrides per variant
bun run src/cli/index.ts experiment --corpus experiments/corpus.json   --variants experiments/variants.json --max-total-usd 300 [--reps 2] [--only cheap-axes] [--run-id <id>]
```

**Use a dedicated clone.** Replays create and delete branches, run `git worktree prune` and add worktrees in the target repo's `.git`. Set `EXPERIMENT_TARGET_REPO_PATH` (a separate clone, e.g. `git clone --reference <your clone> --dissociate <origin url>`) and `EXPERIMENT_WORKTREE_BASE`. The command uses them instead of `TARGET_REPO_PATH` / `WORKTREE_BASE`. It refuses to run against a linked worktree, or against a repo that has worktrees the harness did not create.

Each corpus entry gives a `wiId`, a `baseSha` (the commit on main before the human fix landed) and an optional `commentsBefore` cutoff. The cutoff drops comments from the resolution onward, so the fix cannot leak into the prompt. Each variant is a `name` plus `env` overrides on top of your normal env. A blank value unsets a var. One variant must be named `baseline`.

What a run does:
- **No external writes.** The ADO client is wrapped read-only, `draft-pr-creator` and `worktree-teardown` are dropped, and nothing is pushed. The `pr-message` step still runs, so its cost is measured.
- **Full gate.** `env-provision` and `build-and-test` run as in production, so each run creates its own BC environment. Set `SKIP_BUILD_TEST=true` for a cheap smoke test.
- **Shared analyzer.** The analyzer runs once per WI, on the baseline config, against a detached checkout of `baseSha`. Every variant reuses that output. Set `"rerunAnalyzer": true` on a variant to test the analyzer itself.
- **Referee.** After each run, the six-axis reviewer runs again on the final diff with the **baseline** config. A variant that cheapens the reviewer is never the judge of its own output. Referee and analyzer spend is reported as overhead, not billed to any variant. Turn it off with `--no-referee`.
- **Resumable.** Everything lands under `experiments/runs/<run-id>/<wi>/<variant>-<rep>/`: state, the WI log with its cost table, `diff.patch`, `referee.json` and `result.json`. Rerunning with the same `--run-id` skips finished runs. A run that hit a usage limit (`rate-limited`) writes no `result.json`, so a rerun resumes it at the failed stage.

**Base check.** Before any variant runs, each work item's `baseSha` is deployed once and the tests its fix touches are run, with no LLM calls. Set `fixSha` on the corpus entry to the commit holding the human fix. If the base does not compile, every variant of that work item is skipped. Tests that are already red are listed in the report. Ctrl+C stops after the current step, and a second Ctrl+C exits immediately. Either way, rerun the same `--run-id` to resume.

`report.md` ranks variants on **tokens**, because tokens are what count against the subscription usage limit. The `est. $` column is the SDK's API-price estimate, not a bill. A variant is flagged **cheaper, no quality loss** when all three hold, compared with baseline:
- it uses fewer tokens
- its gate pass rate (compiled and every test green) is at least as high
- its referee blocking+critical count is no higher

A skipped gate never counts as a pass.

## See also

See `PATTERNS.md` for a quick reference of the architectural patterns used.
