import type { PullRequestDetails } from '../types/index.ts';
import type { CollisionGroup } from './al-objects.ts';

export interface PrFixInput {
  pullRequestId: number;
  repository: string;
  pr: PullRequestDetails;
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
 * dry run), else the renumber commit, else the rebase's head. The outcome's
 * `newHead` and the success comment both use it.
 */
export function finalHeadSha(outputs: Record<string, unknown>): string | null {
  if (typeof outputs.pushedCommit === 'string') return outputs.pushedCommit;
  const renumber = outputs.renumber as RenumberOutput | undefined;
  if (renumber?.commit) return renumber.commit;
  return (outputs.rebase as RebaseOutput | undefined)?.newHeadSha ?? null;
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
  | 'rejected';

/** What a held (`awaiting-approval`) result shows the approver. */
export interface PrFixReview {
  preRebaseSha: string;
  targetSha: string;
  targetRefName: string;
  newHead: string;
  commitsReplayed: number;
  /** Each conflict with every conflicted file's diff against the PR's version (`preRebaseSha`). */
  conflicts: (ConflictResolution & { diffs: { path: string; diff: string }[] })[];
  renumbered: RenumberedObject[];
  /** Null when the run had no verification (SKIP_BUILD_TEST). */
  tests: { passed: boolean; codeunits: number } | null;
  /** `git range-diff <target> <preRebaseSha> <newHead>`, capped. */
  rangeDiff: string;
  costUsd: number;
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
}

/** The PR branch already contains its target; nothing to rebase. */
export class PrUpToDateError extends Error {
  override readonly name = 'PrUpToDateError';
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
