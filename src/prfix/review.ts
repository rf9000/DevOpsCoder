import type { PipelineCostInfo, VerificationOutput, WorktreeContext } from '../types/index.ts';
import { redactPat } from '../utils/git-auth.ts';
import type { PrFixGit } from './prfix-git.ts';
import {
  finalHeadSha,
  isCommentJob,
  lastGate,
  type CommentFixOutput,
  type PrFixInput,
  type PrFixReview,
  type PrFixReviewThread,
  type RebaseOutput,
  type RenumberOutput,
} from './types.ts';

type Diff = (run: () => Promise<string>) => Promise<string>;

/**
 * What the approver of a held fix-pr job sees. Throws when the run left
 * neither a rebase nor a comment fix (or no worktree) to review (the caller
 * reports that as an error); a failing diff call only puts
 * `(diff unavailable: ...)` in that field. A rebase-only review carries the
 * rebase fields only; a comment job adds its own and drops the rebase fields
 * when it did not rebase. `failure` is the text for a head the gate has not
 * judged (`commentFix.verdict` null); it never replaces a gate's own failure.
 */
export async function buildReview(
  git: PrFixGit,
  pat: string,
  outputs: Record<string, unknown>,
  failure?: string,
): Promise<PrFixReview> {
  const input = outputs.prFixInput as Partial<PrFixInput>;
  const rebase = outputs.rebase as RebaseOutput | undefined;
  const cf = outputs.commentFix as CommentFixOutput | undefined;
  const wt = outputs.worktree as WorktreeContext | undefined;
  const commentJob = isCommentJob(outputs);
  if (!input.pr || !wt || (!rebase && !commentJob)) throw new Error('hold: the run left no rebase or comment fix to review');
  const newHead = finalHeadSha(outputs) ?? rebase?.newHeadSha ?? '';
  const diff: Diff = async (run) => {
    try {
      return await run();
    } catch (err) {
      return `(diff unavailable: ${redactPat(err instanceof Error ? err.message : String(err), pat)})`;
    }
  };
  // `outputs.verification` is the last build-and-test that ran. In a comment
  // job a later round can fail before it (env-provision) and leave it standing,
  // so it speaks for the held head only when the verdict is green.
  const verification = commentJob && cf?.verdict !== 'green'
    ? undefined
    : (outputs.verification as VerificationOutput | undefined);
  const review: PrFixReview = {
    ...(rebase ? await rebaseReview(git, outputs, wt, rebase, newHead, diff) : {}),
    targetRefName: input.pr.targetRefName,
    newHead,
    tests: verification
      ? { passed: verification.passed, codeunits: new Set(verification.testRuns.map((r) => r.codeunitId)).size }
      : null,
    costUsd: (outputs.cost as PipelineCostInfo | undefined)?.total ?? 0,
  };
  if (cf) review.threads = reviewThreads(input, cf);
  if (cf && commentJob) {
    review.startHead = cf.startHead;
    review.verdict = cf.verdict ?? 'red';
    review.rounds = cf.rounds;
    review.fixDiff = cf.headBeforeFix ? await diff(() => git.diff(wt.path, cf.headBeforeFix, cf.headSha || newHead)) : '';
    review.failure = reviewFailure(cf, failure);
    // Only for a green head: the proposal was made for it, and nothing else can be approved.
    if (cf.verdict === 'green' && cf.description) {
      const d = cf.description;
      review.description = {
        currentTitle: d.basedOn.title,
        currentDescription: d.basedOn.description,
        title: d.title,
        description: d.description,
        reason: d.reason,
      };
    }
  }
  return review;
}

async function rebaseReview(
  git: PrFixGit,
  outputs: Record<string, unknown>,
  wt: WorktreeContext,
  rebase: RebaseOutput,
  newHead: string,
  diff: Diff,
): Promise<Pick<PrFixReview, 'preRebaseSha' | 'targetSha' | 'commitsReplayed' | 'conflicts' | 'renumbered' | 'rangeDiff'>> {
  const conflicts: NonNullable<PrFixReview['conflicts']> = [];
  for (const c of rebase.conflicts) {
    const diffs: { path: string; diff: string }[] = [];
    for (const file of c.files) {
      diffs.push({ path: file, diff: await diff(() => git.fileDiff(wt.path, rebase.preRebaseSha, newHead, file)) });
    }
    conflicts.push({ ...c, diffs });
  }
  return {
    preRebaseSha: rebase.preRebaseSha,
    targetSha: rebase.targetSha,
    commitsReplayed: rebase.commitsReplayed,
    conflicts,
    renumbered: (outputs.renumber as RenumberOutput | undefined)?.renumbered ?? [],
    rangeDiff: await diff(() => git.rangeDiff(wt.path, rebase.targetSha, rebase.preRebaseSha, newHead)),
  };
}

/** Every chosen thread with its latest result; a dropped thread has no snapshot, only its reason. */
function reviewThreads(input: Partial<PrFixInput>, cf: CommentFixOutput): PrFixReviewThread[] {
  const chosen = cf.threads.map((t): PrFixReviewThread => {
    const r = cf.results.find((x) => x.threadId === t.threadId);
    return { ...t, result: r?.action ?? null, text: r?.text ?? null, ...(r?.options ? { options: r.options } : {}) };
  });
  const dropped = cf.dropped.map((d): PrFixReviewThread => ({
    threadId: d.threadId,
    file: null,
    line: null,
    firstCommentId: 0,
    comments: [],
    instruction: input.threads?.find((c) => c.threadId === d.threadId)?.instruction?.trim() || null,
    result: 'dropped',
    text: d.reason,
  }));
  return [...chosen, ...dropped];
}

/**
 * Agrees with the verdict and says why the head is red: green → null; red →
 * the failure of the last round the gate judged; null (head not verified) →
 * `unverified` (e.g. `interrupted before verification`), else `not verified`.
 * A failed, abandoned or refused round's own error stays in `rounds[].error`.
 */
function reviewFailure(cf: CommentFixOutput, unverified: string | undefined): string | null {
  if (cf.verdict === 'green') return null;
  if (cf.verdict === null) return unverified ?? 'not verified';
  return lastGate(cf)?.failure ?? null;
}
