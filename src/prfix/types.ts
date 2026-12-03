import type { PullRequestDetails } from '../types/index.ts';
import type { CollisionGroup } from './al-objects.ts';

export interface PrFixInput {
  pullRequestId: number;
  repository: string;
  pr: PullRequestDetails;
  /** Comment threads to fix; empty or absent for a rebase-only job. */
  threads?: ThreadChoice[];
  /** A comment job rebases only when this is true; a rebase-only job always does. */
  rebase?: boolean;
}

/**
 * `needs-decision`: the fixer found several workable ways to resolve the
 * thread and the choice is not its to make. Nothing was changed for it, so it
 * counts as not fixed wherever `declined` does.
 */
export type ThreadAction = 'fixed' | 'declined' | 'needs-decision';

/** One way to resolve a `needs-decision` thread, offered to the admin. */
export interface ThreadOption {
  label: string;
  detail: string;
}

export interface ThreadResult {
  threadId: number;
  action: ThreadAction;
  text: string;
  /** Present only on `needs-decision`: two to four options. */
  options?: ThreadOption[];
}

export interface GateSummary {
  verdict: 'green' | 'red';
  coderFixable: boolean;
  failure: string | null;
}

export interface FixRound {
  n: number;
  at: string;
  /** The user, or 'auto'. */
  by: string;
  instruction: string | null;
  /** The fixer's; null when no fixer call ran. */
  summary: string | null;
  commit: string | null;
  gate: GateSummary | null;
  /** Spend of this round's fixer call. */
  costUsd: number;
  error: string | null;
}

/** `state.outputs.commentFix` */
export interface CommentFixOutput {
  /** The rebase stages run. */
  rebase: boolean;
  /** The PR head at intake. */
  startHead: string;
  /** HEAD when fix-comments first ran; '' until then. */
  headBeforeFix: string;
  /** HEAD after the last completed fix commit; '' until fix-comments ran. */
  headSha: string;
  threads: ThreadSnapshot[];
  dropped: DroppedThread[];
  /** Latest per thread. */
  results: ThreadResult[];
  rounds: FixRound[];
  /** null: the current head has not been through the gate. */
  verdict: 'green' | 'red' | null;
  /** The next round to run; set by the caller, consumed by fix-comments. Absent for round 1. */
  pending?: { by: string; instruction: string | null };
  /**
   * The check of the PR's own title and description against the green head.
   * Absent: this head has not been checked (or the check failed). Null: checked,
   * the text still holds. Cleared whenever a gate judges a head.
   */
  description?: DescriptionProposal | null;
  /** Set by approve: the admin ticked "Update description". */
  updateDescription?: boolean;
}

/** New PR text proposed after a fix made the old text untrue. */
export interface DescriptionProposal {
  /** The PR's text when the proposal was made; the update is skipped when it has changed since. */
  basedOn: { title: string; description: string };
  /** The whole new title (equal to `basedOn.title` when only the description changes). */
  title: string;
  /** The whole new description. */
  description: string;
  /** One or two sentences: what the fix made untrue. */
  reason: string;
}

/** What `update-description` did after the push; `state.outputs.descriptionUpdate`. */
export type DescriptionUpdate = 'updated' | 'skipped' | 'failed';

function commentFixOf(outputs: Record<string, unknown>): CommentFixOutput | undefined {
  return outputs.commentFix as CommentFixOutput | undefined;
}

/**
 * The gate of the last round a gate judged, or null when none has. A refused,
 * abandoned or failed round records no gate, so it never hides the failure
 * the head is actually held on.
 */
export function lastGate(cf: Pick<CommentFixOutput, 'rounds'>): GateSummary | null {
  for (let i = cf.rounds.length - 1; i >= 0; i--) {
    const gate = cf.rounds[i]?.gate;
    if (gate) return gate;
  }
  return null;
}

/** The job fixes comment threads: `commentFix` holds at least one. */
export function isCommentJob(outputs: Record<string, unknown>): boolean {
  return (commentFixOf(outputs)?.threads?.length ?? 0) > 0;
}

/** No `commentFix` (a rebase-only job), or one that asked for the rebase. */
export function wantsRebase(outputs: Record<string, unknown>): boolean {
  const cf = commentFixOf(outputs);
  return cf === undefined || cf.rebase;
}

export interface ConflictResolution {
  commit: string;
  subject: string;
  files: string[];
  /** The resolver's own summary of how the commit was resolved. */
  summary: string;
  /** Per-file resolution text; a file the resolver omitted has no entry. */
  resolutions: { path: string; resolution: string }[];
}

export interface RebaseOutput {
  preRebaseSha: string;
  targetSha: string;
  newHeadSha: string;
  commitsReplayed: number;
  conflicts: ConflictResolution[];
}

/** One AL object the `renumber-collisions` stage moved to a new ID. */
export interface RenumberedObject {
  type: string;
  name: string;
  /** Repo-relative, forward slashes. */
  file: string;
  /** Repo-relative app directory. */
  app: string;
  oldId: number;
  newId: number;
}

/**
 * Written to `state.outputs.renumber`. `reserved` lists every ID Ninja
 * assigned this run (used or rejected), pushed the moment `assign` returns, so
 * a run that ends without a push can release them even when the stage threw.
 */
export interface RenumberOutput {
  commit: string | null;
  renumbered: RenumberedObject[];
  reserved: ReservedId[];
}

/**
 * What became of a reserved ID:
 * - `used`: the ID applied to the object (also the provisional status the
 *   moment `assign` returns, before it is checked);
 * - `rejected-in-use`: already declared in the app. It is never released,
 *   since unassigning it would free an ID that is in use;
 * - `rejected-out-of-range`: outside the app's `idRanges`.
 */
export type ReservedIdStatus = 'used' | 'rejected-in-use' | 'rejected-out-of-range';

export interface ReservedId {
  type: string;
  id: number;
  /** Absolute path of the .al file. */
  file: string;
  status: ReservedIdStatus;
}

/**
 * The sha the branch ends at: what push-rebased pushed (or would have, in a
 * dry run; a rebase's lease push or a comment job's plain push alike), else a
 * comment job's fix head (`commentFix.headSha`, on top of any rebase), else the
 * renumber commit, else the rebase's head, else a comment job's intake head.
 * The outcome's `newHead`, the review and the success comment all use it.
 */
export function finalHeadSha(outputs: Record<string, unknown>): string | null {
  if (typeof outputs.pushedCommit === 'string') return outputs.pushedCommit;
  const cf = commentFixOf(outputs);
  if (cf?.headSha) return cf.headSha;
  const renumber = outputs.renumber as RenumberOutput | undefined;
  if (renumber?.commit) return renumber.commit;
  const rebased = (outputs.rebase as RebaseOutput | undefined)?.newHeadSha;
  if (rebased !== undefined) return rebased;
  return cf?.startHead || null;
}

export type PrFixStatus =
  | 'rebased'
  | 'up-to-date'
  | 'head-moved'
  | 'conflict-cap'
  | 'unresolved-conflict'
  | 'merge-commits'
  | 'id-collision'
  | 'verification-failed'
  | 'cost-cap'
  | 'cancelled'
  | 'error'
  /** Hold mode: verified and rebased, waiting for Approve before the push. `ok`. */
  | 'awaiting-approval'
  /** A held result was rejected: nothing pushed. Not `ok`. */
  | 'rejected'
  /** A comment job's fix was pushed without a rebase. `ok`. */
  | 'comments-fixed'
  /** A comment job that produced no change: every thread dropped, or the fixer changed nothing. `ok`. */
  | 'no-changes';

/** One chosen thread in the review; a dropped thread has no snapshot, so its location and comments are empty. */
export type PrFixReviewThread = ThreadSnapshot & {
  result: ThreadAction | 'dropped' | null;
  text: string | null;
  /** The options of a `needs-decision` result. */
  options?: ThreadOption[];
};

/**
 * What a held (`awaiting-approval`) result shows the approver. The rebase
 * fields are absent for a comment job that did not rebase; the comment-job
 * fields are absent for a rebase-only job.
 */
export interface PrFixReview {
  preRebaseSha?: string;
  targetSha?: string;
  targetRefName: string;
  newHead: string;
  commitsReplayed?: number;
  /** Each conflict with every conflicted file's diff against the PR's version (`preRebaseSha`). */
  conflicts?: (ConflictResolution & { diffs: { path: string; diff: string }[] })[];
  renumbered?: RenumberedObject[];
  /** Null when the run had no verification (SKIP_BUILD_TEST), and for a comment job whose verdict is not green. */
  tests: { passed: boolean; codeunits: number } | null;
  /** `git range-diff <target> <preRebaseSha> <newHead>`, capped. */
  rangeDiff?: string;
  costUsd: number;
  /** Comment job: the PR head read at intake. */
  startHead?: string;
  /** Comment job: the gate's verdict on `newHead`; red whenever that head has not passed the gate. */
  verdict?: 'green' | 'red';
  threads?: PrFixReviewThread[];
  rounds?: FixRound[];
  /** `git diff <head before fix-comments> <newHead>`, capped. */
  fixDiff?: string;
  /**
   * Why the held head is red: the failure of the last gate that judged it, or,
   * for a head no gate has judged, `not verified` / `interrupted before
   * verification`. Null when green. Never a round's own error, which stays in
   * `rounds[].error`.
   */
  failure?: string | null;
  /**
   * Comment job, green head only: new PR text the fix calls for, next to the
   * text it would replace. Absent when the text still holds. Applied after the
   * push only when the approver asks for it.
   */
  description?: { currentTitle: string; currentDescription: string; title: string; description: string; reason: string };
}

export interface PrFixOutcome {
  ok: boolean;
  status: PrFixStatus;
  pullRequestId: number;
  oldHead: string | null;
  newHead: string | null;
  conflicts: ConflictResolution[];
  /** AL objects the run renumbered to clear an ID collision with the target. */
  renumbered: RenumberedObject[];
  costUsd: number;
  error: string | null;
  /** Set only for `awaiting-approval`. */
  review?: PrFixReview;
  /** Comment job: the latest result per chosen thread. */
  threads?: ThreadResult[];
  /** Comment job: chosen threads that were no longer open at intake. */
  dropped?: DroppedThread[];
  /** Comment job: every round, with its gate, so an ended job's history line keeps them. */
  rounds?: FixRound[];
  /** Set when an approved push was asked to update the PR's title and description. */
  descriptionUpdate?: DescriptionUpdate;
}

/** The PR branch already contains its target; nothing to rebase. */
export class PrUpToDateError extends Error {
  override readonly name = 'PrUpToDateError';
}

/** A comment job with nothing to change: every chosen thread was dropped, or the fixer changed nothing. */
export class NoChangesError extends Error {
  override readonly name = 'NoChangesError';
}

/** A round that changed nothing or whose fixer call failed: the job stays held on its previous verdict. */
export class RoundAbandonedError extends Error {
  override readonly name = 'RoundAbandonedError';
}

/** The rebase would need more conflict resolution than the configured caps allow. */
export class ConflictCapError extends Error {
  override readonly name = 'ConflictCapError';
  constructor(
    readonly reason: string,
    readonly files: string[],
  ) {
    super(reason);
  }
}

/**
 * A conflicting commit that was not (or cannot be) resolved. `reason` says
 * why when it is something other than leftover conflict markers.
 */
export class UnresolvedConflictError extends Error {
  override readonly name = 'UnresolvedConflictError';
  constructor(
    readonly commit: string,
    readonly files: string[],
    reason = 'unresolved conflict',
  ) {
    super(`${reason} in commit ${commit}: ${files.join(', ')}`);
  }
}

/**
 * The PR branch contains merge commits. `git rebase` would linearize them
 * (dropping the merges and whatever resolution they carried), so the pushed
 * branch would no longer be exactly the PR's changes. Refused before the
 * rebase starts.
 */
export class MergeCommitsError extends Error {
  override readonly name = 'MergeCommitsError';
  constructor(readonly count: number) {
    super(`branch contains ${count} merge commit${count === 1 ? '' : 's'}; rebase it manually`);
  }
}

/**
 * AL object ID collisions that cannot be resolved by renumbering a single
 * PR-introduced object.
 */
export class IdCollisionError extends Error {
  override readonly name = 'IdCollisionError';
  constructor(
    readonly groups: CollisionGroup[],
    reason: string,
  ) {
    super(reason);
  }
}

/** The admin's pick of one PR comment thread to fix, with an optional steer. */
export interface ThreadChoice {
  threadId: number;
  instruction?: string;
}

export interface ThreadComment {
  author: string;
  content: string;
  at: string;
}

export interface ThreadSnapshot {
  threadId: number;
  file: string | null;
  line: number | null;
  /** Id of the thread's first comment; replies are parented on it. */
  firstCommentId: number;
  /** Non-deleted text comments, oldest first. */
  comments: ThreadComment[];
  /** The admin's, trimmed; null when blank. */
  instruction: string | null;
}

export interface DroppedThread {
  threadId: number;
  reason: string;
}
