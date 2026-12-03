import type { ActivePullRequest } from '../../types/index.ts';
import type { Logger } from '../../utils/logger.ts';
import type { OpenThread } from '../threads.ts';
import type { PrFixOutcome, ThreadChoice } from '../types.ts';
import type { PrFixCatalog } from './catalog.ts';
import type { ActiveJob, HistoryLine, PendingApproval, PrFixJobStore, QueueEntry } from './store.ts';

type ProgressFn = (stage: string, detail: string | null) => void;

export interface PrFixWorkerDeps {
  store: PrFixJobStore;
  catalog: PrFixCatalog;
  repo: string;
  /** Non-null when the PR fixer cannot run (e.g. its config failed to load). */
  unavailableReason: string | null;
  signInNeeded: () => boolean;
  wiRunningForPr: (prId: number) => boolean;
  runJob: (
    prId: number,
    onProgress: ProgressFn,
    opts: { threads?: ThreadChoice[]; rebase?: boolean; triggeredBy: string },
  ) => Promise<PrFixOutcome>;
  /** Another round on a held comment job; resolves `awaiting-approval` when the job is held again. */
  retry: (prId: number, by: string, instruction: string | null, onProgress: ProgressFn) => Promise<PrFixOutcome>;
  /** The PR's open comment threads, for the dashboard's chooser. */
  listThreads: (prId: number) => Promise<OpenThread[]>;
  /**
   * True while the PR's saved fix-pr state is still held for approval, false
   * when it is not (or there is no state). Throws when it cannot tell (the
   * state file cannot be read): the worker then keeps the job as if held.
   */
  isHeld: (prId: number) => boolean;
  approve: (prId: number, opts: { updateDescription: boolean }) => Promise<PrFixOutcome>;
  reject: (prId: number) => Promise<PrFixOutcome>;
  cleanupInterrupted: (prId: number) => Promise<void>;
  ttlHours: number;
  logger: Logger;
  now: () => Date;
  /**
   * True once the watcher is shutting down: nothing new starts (a queued job
   * or an approve would only run into the abort and be lost), so the queue and
   * the pending approvals survive the restart. Default: never.
   */
  stopping?: () => boolean;
}

export type WorkerResult = { ok: true } | { ok: false; code: 400 | 404 | 409; error: string };

export type PrFixPrState = 'idle' | 'queued' | 'running' | 'awaiting-approval';

export interface PrFixStatusView {
  available: boolean;
  unavailableReason: string | null;
  repo: string;
  prs: Array<ActivePullRequest & { state: PrFixPrState; lastRun: HistoryLine | null }>;
  prsAt: string | null;
  prsError: string | null;
  queue: QueueEntry[];
  pending: PendingApproval[];
  activeJob:
    | (ActiveJob & { phase: string | null; phaseDetail: string | null; phaseSince: string | null; phasesDone: string[] })
    | null;
  waiting: 'signin' | null;
}

export interface PrFixWorker {
  enqueue(prId: number, user: string, opts?: { threads?: ThreadChoice[]; rebase?: boolean }): WorkerResult;
  unqueue(prId: number): WorkerResult;
  /** `updateDescription`: also write the review's proposed PR title and description after the push. */
  requestApprove(prId: number, user: string, opts?: { updateDescription?: boolean }): WorkerResult;
  requestReject(prId: number, user: string): WorkerResult;
  /** Another round on a held comment job, optionally with a fresh instruction. */
  requestRetry(prId: number, user: string, instruction: string | null): WorkerResult;
  threads(prId: number): Promise<{ ok: true; threads: OpenThread[] } | { ok: false; code: 404 | 502; error: string }>;
  status(): PrFixStatusView;
  /** Every finished job, newest first (`GET /stats`). */
  history(): HistoryLine[];
  recover(): Promise<void>;
  expire(): void;
  tick(): void;
  idle(): Promise<void>;
}

/** An approve/reject/retry waiting for the worker; runs ahead of queued jobs. */
interface Decision {
  kind: 'approve' | 'reject' | 'retry';
  prId: number;
  user: string;
  /** Retry only: the admin's note for the round. */
  instruction?: string | null;
  /** Approve only: also write the proposed PR title and description after the push. */
  updateDescription?: boolean;
}

interface Phase {
  phase: string | null;
  phaseDetail: string | null;
  phaseSince: string | null;
  phasesDone: string[];
}

const NO_PHASE: Phase = { phase: null, phaseDetail: null, phaseSince: null, phasesDone: [] };

function failureOutcome(prId: number, error: string): PrFixOutcome {
  return {
    ok: false,
    status: 'error',
    error,
    pullRequestId: prId,
    oldHead: null,
    newHead: null,
    conflicts: [],
    renumbered: [],
    costUsd: 0,
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The hold is a comment job `retryPrFix` accepts: a review with a verdict (only
 * a comment job has one) and at least one chosen thread that was not dropped at
 * intake. The same rule as `isCommentJob` (`commentFix.threads` not empty) seen
 * from the review: a rebase hold whose every chosen thread was dropped lists
 * them, but has no verdict and nothing to fix.
 */
function hasThreadsToFix(item: PendingApproval): boolean {
  return item.review.verdict !== undefined && (item.review.threads ?? []).some((t) => t.result !== 'dropped');
}

/**
 * Runs dashboard fix-pr jobs one at a time: approve/reject decisions first,
 * then the queue head. Everything runs in one process; `inFlight` (not
 * `active.json`) is what keeps a second action from starting.
 */
export function createPrFixWorker(deps: PrFixWorkerDeps): PrFixWorker {
  const { store, catalog, logger } = deps;
  const decisions: Decision[] = [];
  let inFlight: Promise<void> | null = null;
  /** The PR of the action in flight, set synchronously when it starts. */
  let runningPr: number | null = null;
  let phase: Phase = NO_PHASE;

  const iso = () => deps.now().toISOString();
  const duration = (startedAt: string) => deps.now().getTime() - new Date(startedAt).getTime();

  function onProgress(stage: string, detail: string | null): void {
    if (stage === phase.phase) {
      phase = { ...phase, phaseDetail: detail };
      return;
    }
    phase = {
      phase: stage,
      phaseDetail: detail,
      phaseSince: iso(),
      phasesDone: phase.phase ? [...phase.phasesDone, phase.phase] : phase.phasesDone,
    };
  }

  async function runQueuedJob(entry: QueueEntry): Promise<void> {
    const title = entry.title ?? catalog.find(entry.prId)?.title ?? '';
    const job: ActiveJob = { prId: entry.prId, startedAt: iso(), triggeredBy: entry.queuedBy, title };
    store.setActive(job);
    logger.info(`fix-pr: PR ${entry.prId} started (triggered by ${entry.queuedBy})`);
    let outcome: PrFixOutcome;
    try {
      outcome = await deps.runJob(entry.prId, onProgress, {
        ...(entry.threads ? { threads: entry.threads } : {}),
        ...(entry.rebase !== undefined ? { rebase: entry.rebase } : {}),
        triggeredBy: entry.queuedBy,
      });
    } catch (err) {
      logger.error(`fix-pr: PR ${entry.prId} job threw`, err);
      outcome = failureOutcome(entry.prId, message(err));
    }
    if (outcome.status === 'awaiting-approval' && outcome.review) {
      const readyAt = deps.now();
      const expiresAt = new Date(readyAt.getTime() + deps.ttlHours * 3_600_000);
      store.setPending([
        ...store.pending().filter((p) => p.prId !== entry.prId),
        {
          prId: entry.prId,
          title,
          triggeredBy: entry.queuedBy,
          readyAt: readyAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          review: outcome.review,
        },
      ]);
    } else {
      store.appendHistory({
        at: iso(),
        prId: entry.prId,
        title,
        triggeredBy: entry.queuedBy,
        durationMs: duration(job.startedAt),
        outcome,
      });
    }
    logger.info(`fix-pr: PR ${entry.prId} ended ${outcome.status}`);
  }

  async function runDecision(decision: Decision, item: PendingApproval): Promise<void> {
    // active.json first, then the pending item is dropped as the action
    // starts: approve consumes the state's hold marker at once, so the item
    // can never be acted on again whatever the outcome (or a restart
    // mid-action) turns out to be. In that order a crash between the two
    // writes leaves the item pending and re-approvable — recover() records the
    // interruption and its cleanup leaves a still-held state alone — rather
    // than a held state no pending item points at.
    //
    // A retry is the exception: the job stays held while the round runs (the
    // item stays in pending.json, so the panel keeps showing it and a restart
    // finds it), and the item is only replaced or removed when the round ends.
    const retry = decision.kind === 'retry';
    const job: ActiveJob = {
      prId: decision.prId,
      startedAt: iso(),
      triggeredBy: item.triggeredBy,
      title: item.title,
      kind: decision.kind,
    };
    store.setActive(job);
    if (!retry) store.setPending(store.pending().filter((p) => p.prId !== decision.prId));
    logger.info(`fix-pr: PR ${decision.prId} ${decision.kind} by ${decision.user}`);
    let outcome: PrFixOutcome;
    try {
      outcome =
        decision.kind === 'approve'
          ? await deps.approve(decision.prId, { updateDescription: decision.updateDescription === true })
          : retry
            ? await deps.retry(decision.prId, decision.user, decision.instruction ?? null, onProgress)
            : await deps.reject(decision.prId);
    } catch (err) {
      logger.error(`fix-pr: PR ${decision.prId} ${decision.kind} threw`, err);
      // An approve or retry that throws without consuming the hold (the gate
      // is not green, the PR moved on) must not orphan the held state: keep
      // the item so the admin can still act on it.
      if (decision.kind !== 'reject' && heldState(decision.prId) !== false) {
        logger.warn(`fix-pr: PR ${decision.prId} ${decision.kind} failed but the job is still held: ${message(err)}`);
        if (!retry) store.setPending([...store.pending(), item]);
        return;
      }
      outcome = failureOutcome(decision.prId, message(err));
    }
    if (retry && outcome.status === 'awaiting-approval' && outcome.review) {
      // Held again: one write swaps the item, with the approval TTL restarted.
      const readyAt = deps.now();
      const expiresAt = new Date(readyAt.getTime() + deps.ttlHours * 3_600_000);
      store.setPending(
        store.pending().map((p) =>
          p.prId === decision.prId
            ? { ...p, readyAt: readyAt.toISOString(), expiresAt: expiresAt.toISOString(), review: outcome.review as PendingApproval['review'] }
            : p,
        ),
      );
      logger.info(`fix-pr: PR ${decision.prId} retry ended ${outcome.status}`);
      return;
    }
    // The item goes before the history line is written: a crash between the
    // two leaves an interruption record (recover) rather than a duplicate.
    if (retry) store.setPending(store.pending().filter((p) => p.prId !== decision.prId));
    store.appendHistory({
      at: iso(),
      prId: decision.prId,
      title: item.title,
      triggeredBy: item.triggeredBy,
      durationMs: duration(job.startedAt),
      outcome,
      ...(decision.kind === 'approve'
        ? { approvedBy: decision.user }
        : decision.kind === 'reject'
          ? { rejectedBy: decision.user }
          : {}),
    });
    logger.info(`fix-pr: PR ${decision.prId} ${decision.kind} ended ${outcome.status}`);
  }

  /**
   * `deps.isHeld`, with `null` for "could not tell". A caller treats `null`
   * as held: dropping a held job's item orphans its state, environment and
   * reserved IDs, while keeping an item that is not held costs one click that
   * fails and can be rejected.
   */
  function heldState(prId: number): boolean | null {
    try {
      return deps.isHeld(prId);
    } catch (err) {
      logger.warn(`fix-pr: could not tell whether PR ${prId} is still held; keeping it: ${message(err)}`);
      return null;
    }
  }

  async function run(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (err) {
      logger.error('fix-pr: worker action failed', err);
    }
    try {
      store.setActive(null);
    } catch (err) {
      logger.error('fix-pr: could not clear active.json', err);
    }
    phase = NO_PHASE;
    await catalog.refresh();
    runningPr = null;
    inFlight = null;
    // Nothing awaits this promise: a throw here (an unreadable or unwritable
    // queue file) would be an unhandled rejection, which ends the process and
    // every work item running in it.
    try {
      tick();
    } catch (err) {
      logger.error('fix-pr: could not start the next job', err);
    }
  }

  function tick(): void {
    if (inFlight || deps.unavailableReason !== null || deps.stopping?.() || deps.signInNeeded()) return;
    const decision = decisions.shift();
    if (decision) {
      const item = store.pending().find((p) => p.prId === decision.prId);
      if (!item) {
        tick();
        return;
      }
      runningPr = decision.prId;
      inFlight = run(() => runDecision(decision, item));
      return;
    }
    const [head, ...rest] = store.queue();
    if (!head) return;
    store.setQueue(rest);
    runningPr = head.prId;
    phase = NO_PHASE;
    inFlight = run(() => runQueuedJob(head));
  }

  function requestDecision(
    kind: Decision['kind'],
    prId: number,
    user: string,
    instruction?: string | null,
    updateDescription?: boolean,
  ): WorkerResult {
    const item = store.pending().find((p) => p.prId === prId);
    if (!item) return { ok: false, code: 404, error: `PR ${prId} is not awaiting approval` };
    if (kind === 'approve' && item.review.verdict === 'red') return { ok: false, code: 409, error: 'gate is red' };
    if (kind === 'retry' && !hasThreadsToFix(item)) {
      return { ok: false, code: 409, error: 'nothing to fix: no chosen thread is open' };
    }
    const existing = decisions.find((d) => d.prId === prId);
    if (existing) return { ok: false, code: 409, error: `${existing.kind} already requested` };
    // A retry keeps its item pending while it runs, so a second action must not queue behind it.
    if (runningPr === prId) return { ok: false, code: 409, error: 'already running' };
    if (kind === 'retry' && deps.wiRunningForPr(prId)) {
      return { ok: false, code: 409, error: 'a work item is running on this PR' };
    }
    decisions.unshift({
      kind,
      prId,
      user,
      ...(kind === 'retry' ? { instruction: instruction ?? null } : {}),
      ...(kind === 'approve' && updateDescription === true ? { updateDescription: true } : {}),
    });
    tick();
    return { ok: true };
  }

  return {
    enqueue(prId, user, opts) {
      if (deps.unavailableReason !== null) return { ok: false, code: 409, error: deps.unavailableReason };
      if (catalog.at === null) {
        return { ok: false, code: 409, error: catalog.error ? `PR list not loaded yet: ${catalog.error}` : 'PR list not loaded yet' };
      }
      if (runningPr === prId) return { ok: false, code: 409, error: 'already running' };
      if (store.pending().some((p) => p.prId === prId)) {
        return { ok: false, code: 409, error: 'awaiting approval; approve or reject first' };
      }
      const queue = store.queue();
      if (queue.some((q) => q.prId === prId)) return { ok: false, code: 409, error: 'already queued' };
      const pr = catalog.find(prId);
      if (!pr) return { ok: false, code: 409, error: `PR ${prId} is not an active PR` };
      if (deps.wiRunningForPr(prId)) return { ok: false, code: 409, error: 'a work item is running on this PR' };
      store.setQueue([
        ...queue,
        {
          prId,
          queuedBy: user,
          queuedAt: iso(),
          title: pr.title,
          ...(opts?.threads?.length ? { threads: opts.threads, rebase: opts.rebase === true } : {}),
        },
      ]);
      tick();
      return { ok: true };
    },

    unqueue(prId) {
      const queue = store.queue();
      if (!queue.some((q) => q.prId === prId)) return { ok: false, code: 404, error: `PR ${prId} is not queued` };
      store.setQueue(queue.filter((q) => q.prId !== prId));
      return { ok: true };
    },

    requestApprove: (prId, user, opts) => requestDecision('approve', prId, user, undefined, opts?.updateDescription === true),
    requestReject: (prId, user) => requestDecision('reject', prId, user),
    requestRetry: (prId, user, instruction) => requestDecision('retry', prId, user, instruction),

    async threads(prId) {
      if (!catalog.find(prId)) return { ok: false, code: 404, error: `PR ${prId} is not an active PR` };
      try {
        return { ok: true, threads: await deps.listThreads(prId) };
      } catch (err) {
        return { ok: false, code: 502, error: message(err) };
      }
    },

    status() {
      const queue = store.queue();
      const pending = store.pending();
      const history = store.history();
      const active = store.active();
      const stateOf = (prId: number): PrFixPrState => {
        if (runningPr === prId) return 'running';
        if (pending.some((p) => p.prId === prId)) return 'awaiting-approval';
        if (queue.some((q) => q.prId === prId)) return 'queued';
        return 'idle';
      };
      const waitingWork = decisions.length > 0 || queue.length > 0;
      return {
        available: deps.unavailableReason === null,
        unavailableReason: deps.unavailableReason,
        repo: deps.repo,
        prs: catalog.prs.map((pr) => ({
          ...pr,
          state: stateOf(pr.id),
          lastRun: history.find((h) => h.prId === pr.id) ?? null,
        })),
        prsAt: catalog.at,
        prsError: catalog.error,
        queue,
        pending,
        activeJob: active ? { ...active, ...phase, phasesDone: [...phase.phasesDone] } : null,
        waiting: !inFlight && waitingWork && deps.signInNeeded() ? 'signin' : null,
      };
    },

    history: () => store.history(),

    async recover() {
      const active = store.active();
      if (!active) return;
      const item = active.kind === 'retry' ? store.pending().find((p) => p.prId === active.prId) : undefined;
      // A retry killed after its round dropped the hold marker (a terminal
      // ending mid-cleanup) has an item that no state backs any more: it takes
      // the normal interrupted path, item removed, so its environment and IDs
      // are cleaned up rather than failing on the next click.
      // A state that cannot be read is kept the same way: the read error says
      // nothing about the hold, and the interrupted path would delete it.
      if (item && heldState(active.prId) !== false) {
        // A retry's job is still held (its item never left pending.json): keep
        // it, mark the head red since the round's result is unknown, and let
        // the admin run again. No cleanup: that would delete the held state's
        // environment and reserved IDs.
        logger.warn(`fix-pr: PR ${active.prId} retry was interrupted by a restart; the job stays held (red)`);
        store.setPending(
          store
            .pending()
            .map((p) =>
              p.prId === active.prId
                ? { ...p, review: { ...p.review, verdict: 'red', failure: 'interrupted (container restarted); run again' } }
                : p,
            ),
        );
        store.setActive(null);
        return;
      }
      logger.warn(`fix-pr: PR ${active.prId} was interrupted by a restart; recording and cleaning up`);
      // As in runDecision: the item goes before the history line.
      if (item) store.setPending(store.pending().filter((p) => p.prId !== active.prId));
      store.appendHistory({
        at: iso(),
        prId: active.prId,
        title: active.title,
        triggeredBy: active.triggeredBy,
        durationMs: null,
        outcome: failureOutcome(active.prId, 'interrupted (container restarted)'),
      });
      try {
        await deps.cleanupInterrupted(active.prId);
      } catch (err) {
        logger.error(`fix-pr: cleanup of interrupted PR ${active.prId} failed`, err);
      }
      store.setActive(null);
    },

    expire() {
      const now = deps.now().getTime();
      for (const item of store.pending()) {
        if (new Date(item.expiresAt).getTime() > now) continue;
        if (decisions.some((d) => d.prId === item.prId) || runningPr === item.prId) continue;
        logger.info(`fix-pr: PR ${item.prId} approval expired; rejecting`);
        decisions.push({ kind: 'reject', prId: item.prId, user: 'expired' });
      }
      tick();
    },

    tick,

    async idle() {
      while (inFlight) await inFlight;
    },
  };
}
