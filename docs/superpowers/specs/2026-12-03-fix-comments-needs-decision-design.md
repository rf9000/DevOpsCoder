# fix-comments: "needs decision" thread result

## Why

On PR 63020 the fixer investigated a thread, found three ways to resolve it, and
refused to pick one. That was the right call, but the job ended `no-changes`
after 25 seconds and the three options were buried in a decline text. The admin
had to read the history line and retype one option as an instruction.

## Goal

When the fixer finds real alternatives and the choice is not its to make, it
says so in a structured way. The dashboard shows the question and the options,
and one click (or a typed answer) starts the next run with that choice as the
instruction.

## Non-goals

- No new hold state. A job that changed nothing still ends `no-changes`.
- No automatic choice, and no default option.
- The work-item pipeline is untouched.

## Approaches

1. **No hold (chosen).** The outcome carries the options. The dashboard offers
   them on the PR's next comment run. A choice becomes the thread's instruction
   on a new job. Cost: the new job reads the code again (about $0.28 on PR
   63020). No new state, TTL or recovery rule.
2. **Hold for a decision.** The job pauses and the answer resumes it. Today a
   hold needs a fix commit and a gate verdict; this one has neither, so the
   worker, the TTL, `recover()` and the approve/retry rules would all change.
   It saves one worktree setup. Rejected as not worth it.

The user picked approach 1 on 2026-12-03.

## Design

### DevOpsCoder

- `ThreadAction` gains `'needs-decision'`. `ThreadResult` gains optional
  `options: { label: string; detail: string }[]`.
- The fixer's output schema accepts `options` on a thread. The stage
  normalizes rather than rejects, because a reply that fails to parse costs a
  whole retry:
  - `label` is cut to 80 characters and `detail` to 600; an option with an
    empty label is dropped; at most 4 are kept.
  - `needs-decision` with fewer than 2 options left becomes `declined`.
  - `options` on a `fixed` or `declined` thread are dropped.
- Labels and details are PAT-redacted like `text`.
- `needs-decision` is "not fixed" everywhere `declined` is: the thread reply
  after a push reads `Not changed: …`, the commit message lists it by its
  action, and nothing treats it as a change.
- The outcome's `threads` and the review's `threads` carry `options`, so both
  an ended job and a held job show them.
- Prompt (`fix-comments.md`): use `needs-decision` only when there are two or
  more workable ways to resolve the thread and choosing between them is a
  product or design call. Each option says what would change and what it
  costs. Otherwise fix or decline as before. Never use it to avoid a plain fix.

### monitor-the-situation

- `coder-link.ts` schemas and `types.ts` accept `options` on outcome threads
  and review threads (optional; an older agent sends none).
- PR row (`cfLastRun`): a comment run with a `needs-decision` thread shows
  `N need a decision`.
- Comments overlay: for an open thread whose last run asked for a decision,
  show the fixer's text and one button per option, each with its full detail
  visible. A click ticks the thread and writes `<label>: <detail>` into the
  thread's instruction box, where the admin can edit it before **Fix PR**.
- Held overlay: the same block under the thread. A click writes the choice
  into the next-round instruction box, prefixed with the thread id.
- All option text is escaped. A click only fills a text box; nothing is sent
  until the admin presses the existing button.

### Accepted risk

Option text is written by the model from reviewer comments. Once chosen it is
sent as the administrator's instruction, which outranks thread text. The admin
sees the full text before sending and can edit it; that review is the control.

## Tasks

1. DevOpsCoder: types, schema, normalization, redaction, prompt, review and
   outcome passthrough, tests, `CLAUDE.md`.
2. monitor: schemas, types, `cfLastRun`, both overlays, tests.
