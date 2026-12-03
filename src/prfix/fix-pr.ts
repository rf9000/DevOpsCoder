import { createInitialState, runPipeline, type RunPipelineOptions } from '../pipeline/orchestrator.ts';
import type { AbortFlag, Stage } from '../pipeline/stage.ts';
import type { AdoClient } from '../sdk/azure-devops-client.ts';
import type { ContiniaCli } from '../services/continia-cli.ts';
import type { PipelineStateStore } from '../state/state-store.ts';
import { HeadMovedError } from '../suggestions/suggestion-git.ts';
import {
  CostExceededError,
  VerificationFailedError,
  type EnvironmentOutput,
  type PipelineCostInfo,
  type PipelineState,
  type PullRequestDetails,
  type VerificationOutput,
  type WorktreeContext,
} from '../types/index.ts';
import { redactPat } from '../utils/git-auth.ts';
import type { Logger } from '../utils/logger.ts';
import type { CollisionGroup } from './al-objects.ts';
import type { PrFixConfig } from './config.ts';
import { renderFailureComment } from './comment.ts';
import { alErrorLines, gateSummary } from './gate.ts';
import { createNinjaClient, type NinjaClient } from './ninja.ts';
import type { PrFixGit } from './prfix-git.ts';
import { buildReview } from './review.ts';
import {
  ConflictCapError,
  IdCollisionError,
  finalHeadSha,
  isCommentJob,
  MergeCommitsError,
  NoChangesError,
  PrUpToDateError,
  RoundAbandonedError,
  UnresolvedConflictError,
  type CommentFixOutput,
  type DescriptionUpdate,
  type GateSummary,
  type PrFixInput,
  type PrFixOutcome,
  type PrFixStatus,
  type RebaseOutput,
  type RenumberOutput,
  type ThreadChoice,
} from './types.ts';

export interface FixPrDeps {
  prfix: PrFixConfig;
  logger: Logger;
  ado: AdoClient;
  git: PrFixGit;
  continiaCli?: Pick<ContiniaCli, 'deleteEnvironment'>;
  stages: Stage[];
  store: PipelineStateStore;
  pullRequestId: number;
  /** Leave the DemoPortal environment running for inspection. */
  keepEnv: boolean;
  /** Set by the CLI's SIGINT/SIGTERM handler. */
  abortFlag?: AbortFlag;
  now?: () => Date;
  /**
   * Creates a fresh Object ID Ninja client, used to release reserved IDs that
   * were never pushed. `renumber-collisions` closes its own client, so this
   * must hand out a new one per call. Default: built from `prfix.ninjaCommand`.
   */
  ninja?: () => NinjaClient;
  /**
   * Dashboard mode: the pipeline (built without `push-rebased`/`pr-comment`)
   * ends green as `awaiting-approval` with a review, keeping the worktree, the
   * reserved Ninja IDs and the saved state for `approvePrFix`/`rejectPrFix`.
   */
  holdBeforePush?: boolean;
  onProgress?: RunPipelineOptions['onProgress'];
  /** Comment threads to fix (dashboard only); absent or empty for a rebase-only job. */
  threads?: ThreadChoice[];
  /** With `threads`: rebase before fixing ("Rebase first"). */
  rebase?: boolean;
  /** Who queued the job: round 1's `by`. */
  triggeredBy?: string;
  /**
   * Checks the PR's title and description against a comment job's green head
   * and stores a proposal in `commentFix.description` (`proposeDescription`).
   * Best-effort; absent turns the check off.
   */
  proposeDescription?: (state: PipelineState) => Promise<void>;
}

/** A fresh, lazily connecting Ninja client per call, from the fix-pr config. */
export function ninjaFactoryFor(prfix: PrFixConfig): () => NinjaClient {
  return () =>
    createNinjaClient({
      command: prfix.ninjaCommand.command,
      args: prfix.ninjaCommand.args,
      timeoutMs: prfix.ninjaCallTimeoutMs,
      ...(prfix.ninjaGitIdentity ? { gitIdentity: prfix.ninjaGitIdentity } : {}),
    });
}

/** Moved to `gate.ts`; re-exported for existing importers. */
export { alErrorLines };

function statusOf(err: unknown): PrFixStatus {
  if (err instanceof PrUpToDateError) return 'up-to-date';
  if (err instanceof NoChangesError) return 'no-changes';
  if (err instanceof IdCollisionError) return 'id-collision';
  if (err instanceof HeadMovedError) return 'head-moved';
  if (err instanceof ConflictCapError) return 'conflict-cap';
  if (err instanceof UnresolvedConflictError) return 'unresolved-conflict';
  if (err instanceof MergeCommitsError) return 'merge-commits';
  if (err instanceof VerificationFailedError) return 'verification-failed';
  if (err instanceof CostExceededError) return 'cost-cap';
  return 'error';
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs the fix-pr pipeline for one PR and turns its end state into a
 * `PrFixOutcome`. The state is fresh each run (`.state/prfix/<prId>.json` is
 * overwritten), with slug `pr-<prId>` so env-provision names the environment
 * `wi-<prId>-pr-<prId>`.
 *
 * Once `push-rebased` has pushed (`state.outputs.pushed`), the remote branch
 * IS the rebased one: any later failure or cancellation is logged as a warning
 * and the outcome is still `rebased`, so nothing claims the branch is unchanged.
 *
 * A failure comment is best-effort and never posted for up-to-date, a
 * cancelled run, a pushed branch or a dry run. The environment is deleted unless keepEnv — dry
 * runs included, since a dry run still created one. The worktree is removed on
 * success and up-to-date, and kept on failure for inspection; the next run's
 * createWorktree replaces it.
 *
 * With `holdBeforePush`, a green run ends `awaiting-approval` instead (see
 * `concludeRun`); every other ending is the same as without it. A comment job
 * (`threads`) in hold mode also holds on a red gate after its fix commit, after
 * at most `prfix.commentFixAttempts` automatic rounds (see `endCommentRun`).
 */
export async function fixPr(deps: FixPrDeps): Promise<PrFixOutcome> {
  const { pullRequestId } = deps;
  // Without the stage the choices would be dropped silently and the job run as a rebase.
  if (deps.threads && deps.threads.length > 0 && !deps.stages.some((s) => s.name === 'fix-comments')) {
    throw new Error('fix-pr: thread choices were passed to a pipeline without fix-comments');
  }
  const now = deps.now ?? (() => new Date());
  const state = createInitialState(pullRequestId, `pr-${pullRequestId}`, now());
  const input: Pick<PrFixInput, 'pullRequestId' | 'repository' | 'threads' | 'rebase'> = {
    pullRequestId,
    repository: deps.prfix.app.repositoryName,
  };
  if (deps.threads && deps.threads.length > 0) {
    input.threads = deps.threads;
    if (deps.rebase !== undefined) input.rebase = deps.rebase;
  }
  state.outputs.prFixInput = input;
  // fix-comments reads round 1's user from here: commentFix does not exist until intake.
  state.outputs.prFixTriggeredBy = deps.triggeredBy ?? 'unknown';
  return concludeRun(deps, state, deps.stages, deps.holdBeforePush === true);
}

/**
 * "Fix and run again" on a held comment job: one fixer call (or none, when
 * there is no instruction and either the last gate failed on an environment
 * fault or the head carries a fix commit that has not been through the gate:
 * a gate-only round) and one gate run, then held
 * again. Refused, with the job still held, when the banked cost is over the
 * cap. A PR that moved or is no longer active ends the job; anything else
 * (an abandoned round, a failed or cancelled round) leaves it held on its
 * previous verdict. `AWAITING_APPROVAL_KEY` stays set for the whole round, so
 * a restart mid-round finds the job still held.
 */
export async function retryPrFix(
  deps: FixPrDeps & { roundStages: Stage[]; by: string; instruction: string | null },
): Promise<PrFixOutcome> {
  const state = loadHeld(deps);
  if (!isCommentJob(state.outputs)) throw new Error(`PR ${deps.pullRequestId} has no chosen threads; nothing to fix`);
  const cf = state.outputs.commentFix as CommentFixOutput;
  const cap = deps.prfix.app.maxCostUsdPerWi;
  const total = (state.outputs.cost as PipelineCostInfo | undefined)?.total ?? 0;
  if (total > cap) {
    return refuseRound(deps, state, `cost cap reached ($${total.toFixed(2)} of $${cap.toFixed(2)})`);
  }

  // A PR that cannot be read says nothing about the job: the round is refused
  // and the job stays held. Only what the read shows can end it (below).
  const input = state.outputs.prFixInput as Partial<PrFixInput> | undefined;
  let pr: PullRequestDetails;
  try {
    pr = await deps.ado.getPullRequest(input?.repository ?? deps.prfix.app.repositoryName, deps.pullRequestId);
  } catch (err) {
    return refuseRound(deps, state, `could not read PR ${deps.pullRequestId}: ${redactPat(messageOf(err), deps.prfix.app.pat)}`);
  }

  const wt = state.outputs.worktree as WorktreeContext;
  await deps.git.resetHard(wt.path, cf.headSha);
  cf.pending = { by: deps.by, instruction: deps.instruction };
  clearRunMarks(state);
  state.currentStage = 'fix-comments';
  deps.store.save(state);
  const precheck = async (): Promise<void> => checkBeforeRound(deps, cf, pr);
  return concludeRun(deps, state, deps.roundStages.map(clearingEnvDeleted), true, precheck, true);
}

/**
 * env-provision may recreate the environment a green hold deleted, and a later
 * green hold must be able to delete it again, so the marker goes as
 * env-provision starts. Only then: a round that never reaches it (refused,
 * abandoned, failed in the fixer) leaves the environment deleted, and the next
 * hold must not delete it a second time.
 */
function clearingEnvDeleted(stage: Stage): Stage {
  if (stage.name !== 'env-provision') return stage;
  return {
    name: stage.name,
    ...(stage.costFree !== undefined ? { costFree: stage.costFree } : {}),
    canRun: (state) => stage.canRun(state),
    execute: (state, ctx) => {
      delete state.outputs[ENV_DELETED_KEY];
      return stage.execute(state, ctx);
    },
  };
}

/** Records a round that ran nothing, with `error`, and returns the job held as it was. */
async function refuseRound(
  deps: FixPrDeps & { by: string; instruction: string | null },
  state: PipelineState,
  error: string,
): Promise<PrFixOutcome> {
  const cf = state.outputs.commentFix as CommentFixOutput;
  const now = deps.now ?? (() => new Date());
  cf.rounds.push({
    n: cf.rounds.length + 1,
    at: now().toISOString(),
    by: deps.by,
    instruction: deps.instruction,
    summary: null,
    commit: null,
    gate: null,
    costUsd: 0,
    error,
  });
  deps.store.save(state);
  deps.logger.warn(`fix-pr: PR ${deps.pullRequestId} round refused: ${error}`);
  const outcome = await commentHoldOutcome(deps, state);
  if (outcome.status === 'awaiting-approval') await persistHold(deps, state);
  return outcome;
}

/**
 * What a round re-checks, from the PR it read, before it spends anything: the
 * PR is still active (an error ending, as for approve) and its remote head is
 * still the head read at intake (`HeadMovedError`, ending `head-moved`): a
 * developer push is never built on or overwritten.
 */
function checkBeforeRound(deps: FixPrDeps, cf: CommentFixOutput, pr: PullRequestDetails): void {
  if (pr.status !== 'active') throw new Error(`PR ${deps.pullRequestId} is ${pr.status}; not fixed`);
  if (pr.headCommit !== cf.startHead) {
    throw new HeadMovedError(pr.sourceRefName.replace(/^refs\/heads\//, ''), cf.startHead, pr.headCommit);
  }
}

/** A re-entered run starts clean, as approve does. */
function clearRunMarks(state: PipelineState): void {
  delete state.terminalError;
  delete state.cancelled;
  delete state.completedAt;
}

/** Marks a state held by `fixPr` in hold mode; approve and reject accept only such a state. */
const AWAITING_APPROVAL_KEY = 'awaitingApprovalSince';
/** Set when the hold deleted the environment, so approve does not delete it again. */
const ENV_DELETED_KEY = 'environmentDeletedAt';

function loadHeld(deps: FixPrDeps): PipelineState {
  const state = deps.store.load(deps.pullRequestId);
  if (!state || typeof state.outputs[AWAITING_APPROVAL_KEY] !== 'string') {
    throw new Error(`no held fix-pr state for PR ${deps.pullRequestId}`);
  }
  return state;
}

/**
 * Runs `push-rebased`, `pr-comment` and `reply-threads` (`finishStages`) from
 * the state a hold saved. The push leases on the saved `rebase.preRebaseSha` —
 * the head read before the rebase — or, without a rebase, is a plain push that
 * the remote refuses when the PR head moved; either way a developer push since
 * then ends `head-moved`. A comment job held red is refused before anything is
 * consumed, so it stays held. The ending (comment, ID release, cleanup)
 * follows the same rules as `fixPr`.
 */
export async function approvePrFix(
  deps: FixPrDeps & { finishStages: Stage[]; /** The approver ticked "Update description". */ updateDescription?: boolean },
): Promise<PrFixOutcome> {
  const state = loadHeld(deps);
  if (isCommentJob(state.outputs) && (state.outputs.commentFix as CommentFixOutput).verdict !== 'green') {
    throw new Error(`PR ${deps.pullRequestId}: the gate is not green; not pushed`);
  }
  // `update-description` reads the approver's choice from the state, after the push.
  if (isCommentJob(state.outputs)) {
    (state.outputs.commentFix as CommentFixOutput).updateDescription = deps.updateDescription === true;
  }
  // A held result is approved once: whatever happens next consumes it.
  delete state.outputs[AWAITING_APPROVAL_KEY];
  state.currentStage = 'push-rebased';
  delete state.terminalError;
  delete state.cancelled;
  delete state.completedAt;
  deps.store.save(state);
  const precheck = async (): Promise<void> => {
    // A restart between a round's commit and its end-of-stage save can leave
    // the worktree past the held head; approve pushes the held head, so it
    // resets there first. The check below then still compares HEAD with it.
    const wt = state.outputs.worktree as WorktreeContext | undefined;
    const held = finalHeadSha(state.outputs);
    if (isCommentJob(state.outputs) && wt && held) await deps.git.resetHard(wt.path, held);
    await checkBeforeApprovedPush(deps, state.outputs);
  };
  return concludeRun(deps, state, deps.finishStages, false, precheck);
}

/**
 * What approve re-checks before pushing a held result: the worktree still
 * sits on the head that was reviewed (anything else would push commits nobody
 * saw), and the PR is still active (a completed or abandoned PR must not get a
 * rewritten branch). A failed check ends the approve as `error` with the usual
 * failure ending: IDs released, worktree and state kept for inspection.
 */
async function checkBeforeApprovedPush(deps: FixPrDeps, outputs: Record<string, unknown>): Promise<void> {
  const wt = outputs.worktree as WorktreeContext | undefined;
  const reviewed = finalHeadSha(outputs);
  if (!wt || !reviewed) throw new Error(`PR ${deps.pullRequestId}: the held state has no reviewed head; not pushed`);
  const head = await deps.git.headSha(wt.path);
  if (head !== reviewed) {
    throw new Error(`PR ${deps.pullRequestId}: worktree head ${head} is not the reviewed head ${reviewed}; not pushed`);
  }
  const input = outputs.prFixInput as Partial<PrFixInput> | undefined;
  const pr = await deps.ado.getPullRequest(input?.repository ?? deps.prfix.app.repositoryName, deps.pullRequestId);
  if (pr.status !== 'active') throw new Error(`PR ${deps.pullRequestId} is ${pr.status}; not pushed`);
}

/**
 * Discards a held result: releases its reserved IDs, deletes the environment
 * if the hold could not (or kept it), and removes its worktree. Nothing is pushed.
 */
export async function rejectPrFix(deps: FixPrDeps): Promise<PrFixOutcome> {
  const state = loadHeld(deps);
  delete state.outputs[AWAITING_APPROVAL_KEY];
  deps.store.save(state);
  await releaseReservedIds(deps, state.outputs.renumber as RenumberOutput | undefined);
  await deleteEnvironment(deps, state.outputs);
  const wt = state.outputs.worktree as WorktreeContext | undefined;
  if (wt) {
    try {
      await deps.git.removeWorktree(wt);
    } catch (err) {
      deps.logger.warn(`fix-pr: worktree removal failed :: ${messageOf(err)}`);
    }
  }
  return buildOutcome(deps.pullRequestId, state.outputs, 'rejected', null);
}

/**
 * After a restart killed a dashboard job mid-run: what `fixPr`'s own cleanup
 * would have done, from the saved state. Deletes the fix-pr environment
 * (name-checked, and not when the run already deleted it) and, unless the push
 * happened, releases the reserved Ninja IDs. A state still held for approval
 * belongs to its pending item and is left alone. The worktree and the state
 * stay for inspection, as for any failed run. Best-effort: logs, never throws.
 */
export async function cleanupInterruptedPrFix(deps: FixPrDeps): Promise<void> {
  const { logger, pullRequestId } = deps;
  try {
    const state = deps.store.load(pullRequestId);
    if (!state) {
      logger.warn(`fix-pr: no saved state for interrupted PR ${pullRequestId}; nothing to clean up`);
      return;
    }
    if (typeof state.outputs[AWAITING_APPROVAL_KEY] === 'string') {
      logger.warn(`fix-pr: PR ${pullRequestId} is held for approval; leaving its environment and IDs`);
      return;
    }
    // Before anything else, as in cleanUp: Ninja resolves each ID's app from its file.
    if (state.outputs.pushed !== true) await releaseReservedIds(deps, state.outputs.renumber as RenumberOutput | undefined);
    await deleteEnvironment({ ...deps, keepEnv: false }, state.outputs);
  } catch (err) {
    logger.warn(`fix-pr: cleanup of interrupted PR ${pullRequestId} failed :: ${redactPat(messageOf(err), deps.prfix.app.pat)}`);
  }
}

function buildOutcome(
  pullRequestId: number,
  outputs: Record<string, unknown>,
  status: PrFixStatus,
  error: string | null,
): PrFixOutcome {
  const input = outputs.prFixInput as Partial<PrFixInput>;
  const rebase = outputs.rebase as RebaseOutput | undefined;
  const renumber = outputs.renumber as RenumberOutput | undefined;
  const cf = outputs.commentFix as CommentFixOutput | undefined;
  return {
    ok: OK_STATUSES.has(status),
    status,
    pullRequestId,
    oldHead: input.pr?.headCommit ?? null,
    newHead: finalHeadSha(outputs),
    conflicts: rebase?.conflicts ?? [],
    renumbered: renumber?.renumbered ?? [],
    costUsd: (outputs.cost as PipelineCostInfo | undefined)?.total ?? 0,
    error,
    ...(cf ? { threads: cf.results, dropped: cf.dropped, rounds: cf.rounds } : {}),
    ...(typeof outputs.descriptionUpdate === 'string' ? { descriptionUpdate: outputs.descriptionUpdate as DescriptionUpdate } : {}),
  };
}

const OK_STATUSES: ReadonlySet<PrFixStatus> = new Set<PrFixStatus>([
  'rebased',
  'up-to-date',
  'awaiting-approval',
  'comments-fixed',
  'no-changes',
]);

/** A pushed branch: rebased, or (a comment job without a rebase) the fix added on top. */
function pushedStatus(outputs: Record<string, unknown>): PrFixStatus {
  return outputs.rebase ? 'rebased' : 'comments-fixed';
}

/** A failed `concludeRun` precheck: its message is the outcome's error, with no stage prefix. */
class PrecheckError extends Error {}

/**
 * Runs `stages` on `state` and turns the end state into the outcome, then
 * posts the failure comment and cleans up — the one place these rules live
 * for `fixPr`, `approvePrFix` and `retryPrFix`. With `hold`, a green run that
 * pushed nothing ends `awaiting-approval` with a review: the environment is
 * deleted (unless keepEnv), the IDs and worktree stay, and the state is saved
 * for approval. A comment job in hold mode ends through `endCommentRun`, which
 * may also hold red and may run one automatic round (`retry` false only).
 * `precheck` runs before the stages; what it throws is the outcome's error as
 * is, except a `HeadMovedError`, which keeps its status. A terminal ending
 * reached from a held state (a retry) first drops the hold marker, so a dead
 * job is never loadable as held.
 */
async function concludeRun(
  deps: FixPrDeps,
  state: PipelineState,
  stages: Stage[],
  hold: boolean,
  precheck?: () => Promise<void>,
  retry = false,
): Promise<PrFixOutcome> {
  let outcome: PrFixOutcome;
  let collisions: CollisionGroup[] | undefined;
  // True once a gate has judged a fix commit in this call (always, in a retry).
  let inRound = retry;
  let check = precheck;
  for (;;) {
    const run = await runOnce(deps, state, stages, check);
    check = undefined;
    if (hold && !run.precheckFailed && state.outputs.pushed !== true && isCommentJob(state.outputs)) {
      const ended = await endCommentRun(deps, state, run.err, { retry, inRound });
      if (ended === 'again') {
        inRound = true;
        continue;
      }
      if (ended) {
        outcome = ended;
        break;
      }
    }
    ({ outcome, collisions } = await plainOutcome(deps, state, run.err, hold));
    break;
  }

  if (outcome.status === 'awaiting-approval') {
    await persistHold(deps, state);
    return outcome;
  }
  if (typeof state.outputs[AWAITING_APPROVAL_KEY] === 'string') {
    delete state.outputs[AWAITING_APPROVAL_KEY];
    deps.store.save(state);
  }
  await postFailureComment(deps, state.outputs.prFixInput as Partial<PrFixInput>, outcome, collisions);
  await cleanUp(deps, state.outputs, outcome);
  return outcome;
}

/** The precheck (if any), then the pipeline from `state.currentStage`. Never throws. */
async function runOnce(
  deps: FixPrDeps,
  state: PipelineState,
  stages: Stage[],
  precheck: (() => Promise<void>) | undefined,
): Promise<{ err: unknown; precheckFailed: boolean }> {
  if (precheck) {
    try {
      await precheck();
    } catch (err) {
      return { err: err instanceof HeadMovedError ? err : new PrecheckError(messageOf(err)), precheckFailed: true };
    }
  }
  try {
    await runPipeline({
      stages,
      state,
      context: {
        config: deps.prfix.app,
        logger: deps.logger,
        abortFlag: deps.abortFlag ?? { aborted: false },
        signal: new AbortController().signal,
        now: deps.now ?? (() => new Date()),
      },
      store: deps.store,
      ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
    });
    return { err: null, precheckFailed: false };
  } catch (err) {
    return { err, precheckFailed: false };
  }
}

/** The outcome of a run that is not a held comment job: exactly fix-pr's rules before comment jobs existed. */
async function plainOutcome(
  deps: FixPrDeps,
  state: PipelineState,
  runErr: unknown,
  hold: boolean,
): Promise<{ outcome: PrFixOutcome; collisions?: CollisionGroup[] }> {
  const { logger, pullRequestId } = deps;
  const build = (status: PrFixStatus, error: string | null): PrFixOutcome =>
    buildOutcome(pullRequestId, state.outputs, status, error);
  let err = runErr;
  if (err === null) {
    if (state.cancelled && state.outputs.pushed === true) {
      logger.warn(`fix-pr: cancelled after the branch was pushed; reporting PR ${pullRequestId} as ${pushedStatus(state.outputs)}`);
      return { outcome: build(pushedStatus(state.outputs), null) };
    }
    if (state.cancelled) return { outcome: build('cancelled', 'cancelled') };
    if (!hold || state.outputs.pushed === true) return { outcome: build(pushedStatus(state.outputs), null) };
    try {
      const review = await buildReview(deps.git, deps.prfix.app.pat, state.outputs);
      return { outcome: { ...build('awaiting-approval', null), review } };
    } catch (reviewErr) {
      err = reviewErr;
    }
  }

  const status = statusOf(err);
  let text = messageOf(err);
  if (status === 'verification-failed') {
    // Otherwise the cause is visible only in the state file.
    const al = alErrorLines(
      state.outputs.verification as VerificationOutput | undefined,
      undefined,
      (state.outputs.worktree as WorktreeContext | undefined)?.path,
    );
    if (al.length > 0) text = `${text}\n${al.join('\n')}`;
  }
  const message = redactPat(text, deps.prfix.app.pat);
  const collisions = err instanceof IdCollisionError ? { collisions: err.groups } : {};
  if (state.outputs.pushed === true) {
    const stage = state.terminalError?.stage ?? 'fix-pr';
    const pushed = pushedStatus(state.outputs);
    logger.warn(`fix-pr: ${stage} failed after the branch was pushed; reporting PR ${pullRequestId} as ${pushed} :: ${message}`);
    return { outcome: build(pushed, null) };
  }
  if (status === 'up-to-date' || status === 'no-changes') return { outcome: build(status, null) };
  if (err instanceof PrecheckError) {
    logger.warn(`fix-pr: ${message}`);
    return { outcome: build('error', message) };
  }
  if (status === 'error') {
    const stage = state.terminalError?.stage ?? 'fix-pr';
    return { outcome: build(status, `${stage}: ${message}`), ...collisions };
  }
  return { outcome: build(status, message), ...collisions };
}

/**
 * How a comment job's run in hold mode ends: an outcome (held, or terminal), `'again'` after setting up an
 * automatic round, or undefined to take `plainOutcome`'s terminal rules unchanged:
 * - `NoChangesError` → `no-changes` (plain);
 * - cancelled → `cancelled` in the initial run (plain); a cancelled retry stays held;
 * - `RoundAbandonedError` → held on the previous verdict (no gate ran);
 * - a failure that is not a gate result → terminal before any gate ran, held once one has (`inRound`);
 * - a red gate with no fix commit (`headSha === headBeforeFix`) in the initial run → terminal (plain);
 * - otherwise the gate's verdict is recorded on the last round, and the job runs one automatic round
 *   (initial run, coder-fixable red, under `commentFixAttempts` and the cost cap) or holds.
 */
async function endCommentRun(
  deps: FixPrDeps,
  state: PipelineState,
  err: unknown,
  o: { retry: boolean; inRound: boolean },
): Promise<PrFixOutcome | 'again' | undefined> {
  const cf = state.outputs.commentFix as CommentFixOutput;
  const pat = deps.prfix.app.pat;
  if (err instanceof NoChangesError) return undefined;
  if (state.cancelled) {
    if (!o.retry) return undefined;
    return holdComment(deps, state, { interrupted: true });
  }
  if (err instanceof RoundAbandonedError) return holdComment(deps, state);
  const gate = gateSummary(state, err, (state.outputs.worktree as WorktreeContext | undefined)?.path, pat);
  if (gate === null) {
    return o.inRound ? holdComment(deps, state, { roundFailed: redactPat(messageOf(err), pat) }) : undefined;
  }
  if (gate.verdict === 'red' && !o.inRound && cf.headSha === cf.headBeforeFix) return undefined;
  recordGate(state, cf, gate, pat);
  if (!o.retry && wantsAutoRound(deps, state, cf, gate)) {
    cf.pending = { by: 'auto', instruction: null };
    state.currentStage = 'fix-comments';
    clearRunMarks(state);
    deps.store.save(state);
    deps.logger.info(`fix-pr: PR ${deps.pullRequestId} gate red after a fix; automatic round ${cf.rounds.length + 1}`);
    return 'again';
  }
  if (gate.verdict === 'green' && deps.proposeDescription) {
    // Best-effort by contract, and guarded again here: a green head must hold whatever this does.
    try {
      await deps.proposeDescription(state);
    } catch (descErr) {
      delete cf.description;
      deps.logger.warn(`fix-pr: PR ${deps.pullRequestId} description check threw :: ${redactPat(messageOf(descErr), pat)}`);
    }
  }
  return holdComment(deps, state);
}

/** The gate's verdict on the head the last round left; the orchestrator's terminal error is the gate's result, not the job's. */
function recordGate(state: PipelineState, cf: CommentFixOutput, gate: GateSummary, pat: string): void {
  const last = cf.rounds.at(-1);
  if (last) last.gate = { ...gate, failure: gate.failure === null ? null : redactPat(gate.failure, pat) };
  cf.verdict = gate.verdict;
  // A proposal belongs to the head it was made for; a new verdict means a new head or a new gate run.
  delete cf.description;
  delete state.terminalError;
}

/** Initial run only (the caller checks): a coder-fixable red, automatic rounds left, and the banked cost not over the cap. */
function wantsAutoRound(deps: FixPrDeps, state: PipelineState, cf: CommentFixOutput, gate: GateSummary): boolean {
  if (gate.verdict !== 'red' || !gate.coderFixable) return false;
  if (cf.rounds.filter((r) => r.by === 'auto').length >= deps.prfix.commentFixAttempts) return false;
  const total = (state.outputs.cost as PipelineCostInfo | undefined)?.total ?? 0;
  return total <= deps.prfix.app.maxCostUsdPerWi;
}

/**
 * Holds a comment job on `commentFix.verdict` (null, i.e. a head the gate
 * has not passed, holds red). `roundFailed`: the round failed outside the gate;
 * it is recorded with that error (when fix-comments did not record it). The
 * review's failure still follows the gate (see `reviewFailure`): a round's
 * own error lives in `rounds[].error` only. `interrupted`: a cancelled round.
 * Both reset the worktree to the held head, so it holds exactly what the
 * review shows.
 */
async function holdComment(
  deps: FixPrDeps,
  state: PipelineState,
  o: { roundFailed?: string; interrupted?: boolean } = {},
): Promise<PrFixOutcome> {
  const cf = state.outputs.commentFix as CommentFixOutput;
  const now = deps.now ?? (() => new Date());
  if (o.roundFailed !== undefined && cf.pending) {
    const { by, instruction } = cf.pending;
    cf.rounds.push({
      n: cf.rounds.length + 1, at: now().toISOString(), by, instruction,
      summary: null, commit: null, gate: null, costUsd: 0, error: o.roundFailed,
    });
    delete cf.pending;
  }
  if (o.roundFailed !== undefined || o.interrupted) await resetToHeld(deps, state, cf);
  delete state.terminalError;
  delete state.cancelled;
  const failure = o.interrupted && cf.verdict === null ? 'interrupted before verification' : undefined;
  deps.logger.info(`fix-pr: PR ${deps.pullRequestId} held ${cf.verdict ?? 'red (not verified)'}`);
  return commentHoldOutcome(deps, state, failure);
}

/** Best-effort: a failed reset only warns; the next round resets again before it starts. */
async function resetToHeld(deps: FixPrDeps, state: PipelineState, cf: CommentFixOutput): Promise<void> {
  const wt = state.outputs.worktree as WorktreeContext | undefined;
  if (!wt || !cf.headSha) return;
  try {
    await deps.git.resetHard(wt.path, cf.headSha);
  } catch (err) {
    deps.logger.warn(`fix-pr: resetting ${wt.path} to the held head failed :: ${redactPat(messageOf(err), deps.prfix.app.pat)}`);
  }
}

/** `awaiting-approval` with the review, or an error outcome when no review can be built. */
async function commentHoldOutcome(deps: FixPrDeps, state: PipelineState, failure?: string): Promise<PrFixOutcome> {
  try {
    const review = await buildReview(deps.git, deps.prfix.app.pat, state.outputs, failure);
    return { ...buildOutcome(deps.pullRequestId, state.outputs, 'awaiting-approval', null), review };
  } catch (err) {
    return buildOutcome(deps.pullRequestId, state.outputs, 'error', `fix-pr: ${redactPat(messageOf(err), deps.prfix.app.pat)}`);
  }
}

/**
 * Saves a hold. The environment goes when the held head is green (as for a
 * rebase-only hold) and stays when it is red, so the next round skips the
 * boot and the installs.
 */
async function persistHold(deps: FixPrDeps, state: PipelineState): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const cf = state.outputs.commentFix as CommentFixOutput | undefined;
  const green = !isCommentJob(state.outputs) || cf?.verdict === 'green';
  if (green && (await deleteEnvironment(deps, state.outputs))) state.outputs[ENV_DELETED_KEY] = now().toISOString();
  state.outputs[AWAITING_APPROVAL_KEY] = now().toISOString();
  deps.store.save(state);
  deps.logger.info(
    `fix-pr: PR ${deps.pullRequestId} awaits approval; keeping worktree and reserved IDs${green ? '' : ' and the environment'}`,
  );
}

async function postFailureComment(
  deps: FixPrDeps,
  input: Partial<PrFixInput>,
  outcome: PrFixOutcome,
  collisions: CollisionGroup[] | undefined,
): Promise<void> {
  if (outcome.ok || outcome.status === 'cancelled' || deps.prfix.app.dryRun) return;
  // Without the PR (intake failed) there is no target branch to name, and
  // likely no PR to comment on.
  if (!input.pr) return;
  try {
    await deps.ado.createPullRequestThread({
      repositoryName: deps.prfix.app.repositoryName,
      pullRequestId: deps.pullRequestId,
      content: renderFailureComment({ pr: input.pr, outcome, ...(collisions ? { collisions } : {}) }),
    });
  } catch (err) {
    deps.logger.warn(`fix-pr: failure comment on PR ${deps.pullRequestId} not posted :: ${redactPat(messageOf(err), deps.prfix.app.pat)}`);
  }
}

/**
 * Releases every ID `renumber-collisions` reserved, for a run that ends
 * without a push (dry run, failure, cancel); a pushed branch uses them. Each
 * unassign is best-effort: a failure only warns and leaves that ID reserved.
 * An ID rejected because the app already declares it is never released:
 * unassigning it would free an ID that is in use.
 */
async function releaseReservedIds(deps: FixPrDeps, renumber: RenumberOutput | undefined): Promise<void> {
  const reserved = (renumber?.reserved ?? []).filter((r) => r.status !== 'rejected-in-use');
  if (reserved.length === 0) return;
  const { logger } = deps;
  logger.info(`fix-pr: releasing ${reserved.length} reserved Ninja ID(s)`);
  let client: NinjaClient;
  try {
    client = (deps.ninja ?? ninjaFactoryFor(deps.prfix))();
  } catch (err) {
    logger.warn(`fix-pr: could not create a Ninja client to release ${reserved.length} reserved ID(s) :: ${messageOf(err)}`);
    return;
  }
  try {
    for (const [i, r] of reserved.entries()) {
      try {
        await client.unassign(r.type, r.id, r.file);
        logger.info(`fix-pr: released reserved ${r.type} ${r.id} (${r.file})`);
      } catch (err) {
        const message = messageOf(err);
        logger.warn(`fix-pr: could not release reserved ${r.type} ${r.id} (${r.file}) :: ${message}`);
        // The server never started: every further call would wait out its own connect timeout.
        if (message.includes('could not start')) {
          const left = reserved.slice(i).map((x) => `${x.type} ${x.id} (${x.file})`);
          logger.warn(`fix-pr: Ninja could not start; ${left.length} reserved ID(s) left unreleased, release by hand: ${left.join(', ')}`);
          break;
        }
      }
    }
  } finally {
    try {
      await client.close();
    } catch (err) {
      logger.warn(`fix-pr: closing the Ninja client failed :: ${messageOf(err)}`);
    }
  }
}

/**
 * Deletes the run's environment unless keepEnv, a hold already deleted it, or
 * its name is not a fix-pr one. True when it was deleted here.
 */
async function deleteEnvironment(deps: FixPrDeps, outputs: Record<string, unknown>): Promise<boolean> {
  const { logger, pullRequestId } = deps;
  const env = outputs.environment as EnvironmentOutput | undefined;
  const wt = outputs.worktree as WorktreeContext | undefined;
  if (!env || typeof outputs[ENV_DELETED_KEY] === 'string') return false;
  if (deps.keepEnv) {
    logger.info(`fix-pr: keeping environment ${env.envId} (${env.url ?? 'no url'})`);
    return false;
  }
  if (!env.name.startsWith(`wi-${pullRequestId}-pr-`)) {
    logger.warn(`fix-pr: not deleting environment ${env.envId} — '${env.name}' is not a fix-pr name`);
    return false;
  }
  if (!deps.continiaCli) return false;
  try {
    await deps.continiaCli.deleteEnvironment(env.envId, { worktreePath: wt?.path ?? deps.prfix.app.targetRepoPath });
    logger.info(`fix-pr: deleted environment ${env.envId}`);
    return true;
  } catch (err) {
    logger.warn(`fix-pr: could not delete environment ${env.envId} :: ${messageOf(err)}`);
    return false;
  }
}

async function cleanUp(deps: FixPrDeps, outputs: Record<string, unknown>, outcome: PrFixOutcome): Promise<void> {
  const { logger } = deps;
  const wt = outputs.worktree as WorktreeContext | undefined;

  // Before the worktree goes: Ninja resolves each ID's app from its file.
  if (outputs.pushed !== true) await releaseReservedIds(deps, outputs.renumber as RenumberOutput | undefined);

  await deleteEnvironment(deps, outputs);

  if (!wt) return;
  if (outcome.ok) {
    try {
      await deps.git.removeWorktree(wt);
    } catch (err) {
      logger.warn(`fix-pr: worktree removal failed :: ${messageOf(err)}`);
    }
  } else {
    logger.warn(`fix-pr: ${outcome.status}; keeping worktree ${wt.path} for inspection`);
  }
}
