import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { Stage } from '../stage.ts';
import type { ContiniaCli } from '../../services/continia-cli.ts';
import type { WorktreeManager } from '../../services/worktree-manager.ts';
import type { Logger } from '../../utils/logger.ts';
import {
  BaseCheckFailedError,
  CostExceededError,
  type AppConfig,
  type BaseCheckOutput,
  type DeployAppResult,
  type EnvironmentOutput,
  type WorktreeContext,
} from '../../types/index.ts';
import { discoverAlApps as defaultDiscoverAlApps, resolveDeployOrder, type AlApp } from '../../utils/al-app-graph.ts';
import { defaultGetCurrentHeadSha, isAbortError } from './_stage-helpers.ts';
import {
  ensureEnvironmentReady,
  installSetupDependencies,
  runVerificationRound,
  type VerificationSetupCache,
} from './_verification.ts';

/**
 * Deploy codes that say the base commit's own source does not build.
 * Narrower than `CODER_FIXABLE_DEPLOY_CODES` on purpose: `publish-failed` on an
 * untouched commit is far more often the environment (a schema or version
 * clash) than the code, and a failed row with no code cannot be judged at all.
 * Stopping a work item needs a verdict the check can actually stand behind.
 */
export const BASE_BROKEN_DEPLOY_CODES = new Set(['compile-failed', 'compile-produced-no-app']);

/** Remembers which base commits compiled, so several work items on one commit deploy once. */
export interface BaseCheckCache {
  has(baseSha: string, fingerprint: string): boolean;
  put(baseSha: string, fingerprint: string): void;
}

/**
 * `<stateDir>/base-check/<sha>.json`. Only a green result is stored: a red one
 * can come from a stale ruleset overlay or compiler, which an operator fixes
 * without main moving, and a remembered failure would then block every work
 * item until it did. Re-running a red check costs minutes and no money.
 * Reads and writes are best-effort; a cache fault only costs a repeat check.
 */
export function createFileBaseCheckCache(dir: string): BaseCheckCache {
  const fileOf = (baseSha: string): string => join(dir, `${baseSha}.json`);
  return {
    has(baseSha, fingerprint) {
      try {
        if (!existsSync(fileOf(baseSha))) return false;
        const stored = JSON.parse(readFileSync(fileOf(baseSha), 'utf-8')) as { fingerprint?: unknown };
        return stored.fingerprint === fingerprint;
      } catch {
        return false;
      }
    },
    put(baseSha, fingerprint) {
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(fileOf(baseSha), JSON.stringify({ fingerprint }), 'utf-8');
      } catch {
        // Best-effort: the next work item on this commit runs the check again.
      }
    },
  };
}

export interface BaseCheckDeps {
  config: AppConfig;
  continiaCli: ContiniaCli;
  worktreeManager: WorktreeManager;
  logger: Logger;
  /** Default: a file cache under `<stateDir>/base-check`. */
  cache?: BaseCheckCache;
  /** Test override for the HEAD-sha lookup. */
  getCurrentHeadSha?: (worktreePath: string) => Promise<string>;
  /** Test override for the app.json scan. */
  discoverAlApps?: (worktreePath: string) => AlApp[];
}

/**
 * Compile the configured apps from the untouched base commit before the coder
 * runs, with no LLM call.
 *
 * Without it a main that does not build is discovered by the in-loop gate,
 * which cannot tell it from a break the coder made and hands it to the fixer.
 * On WI 85004 the fixer rewrote a test file from main to satisfy the analyzers;
 * the edit pulled that file's tests into the final gate, they went red, and
 * four more fix attempts chased them.
 *
 * Three outcomes, recorded in `state.outputs.baseCheck`:
 * - `ok`: continue.
 * - `compile-failed`: throw `BaseCheckFailedError`. The pristine worktree is
 *   removed and the pipeline is rewound to `worktree-setup`, so a retry (the
 *   trigger tag re-added once main is fixed) branches from the new main rather
 *   than re-checking the broken commit forever.
 * - `unchecked`: the check could not judge. Logged at WARN and the pipeline
 *   continues; the in-loop gate and `build-and-test` still verify the change.
 *   Same asymmetry as the in-loop gate: a judgement that cannot be made must
 *   not block a run.
 *
 * The deploys also install every dependency and publish the apps, so the
 * gates that follow start from a warm environment and a warm setup cache.
 */
export function createBaseCheckStage(deps: BaseCheckDeps): Stage {
  const { config } = deps;
  const getHead = deps.getCurrentHeadSha ?? defaultGetCurrentHeadSha;
  const discoverApps = deps.discoverAlApps ?? defaultDiscoverAlApps;
  const cache = deps.cache ?? createFileBaseCheckCache(join(config.stateDir, 'base-check'));

  return {
    name: 'base-check',
    costFree: true,
    canRun: () => true,
    async execute(state, ctx) {
      const worktree = state.outputs.worktree as WorktreeContext | undefined;
      const environment = state.outputs.environment as EnvironmentOutput | undefined;
      const configured = config.baseCheckAppPaths ?? [];

      const record = (
        status: BaseCheckOutput['status'],
        apps: string[],
        extra: Partial<BaseCheckOutput> = {},
      ): BaseCheckOutput => {
        const output: BaseCheckOutput = {
          status,
          baseSha: worktree?.baseSha ?? '',
          apps,
          checkedAt: ctx.now().toISOString(),
          ...extra,
        };
        state.outputs.baseCheck = output;
        return output;
      };
      const unchecked = (reason: string, apps: string[] = []) => {
        deps.logger.warn(`base-check: ${reason} — not checked, continuing`);
        record('unchecked', apps, { reason });
        return state;
      };

      if (!worktree || !environment) return unchecked('worktree/environment not populated');
      if (configured.length === 0) return unchecked('no apps configured (BASE_CHECK_APP_PATHS)');

      const previous = state.outputs.baseCheck as BaseCheckOutput | undefined;
      if (previous?.status === 'ok' && previous.baseSha === worktree.baseSha) return state;

      let appPaths: string[] = [];
      let failed: DeployAppResult[] = [];
      try {
        // The worktree is the only checkout of the base commit there is. Once a
        // resumed work item holds commits, deploying it says nothing about main.
        const head = await getHead(worktree.path);
        if (head !== worktree.baseSha) {
          return unchecked(`worktree HEAD ${head.slice(0, 9)} is no longer the base commit ${worktree.baseSha.slice(0, 9)}`);
        }

        const appGraph = discoverApps(worktree.path);
        const known = new Set(appGraph.map((a) => a.dir));
        const missing = configured.filter((dir) => !known.has(dir));
        if (missing.length > 0) {
          deps.logger.warn(`base-check: no app.json for ${missing.join(', ')} — left out of the check`);
        }
        appPaths = resolveDeployOrder(appGraph, configured.filter((dir) => known.has(dir)));
        if (appPaths.length === 0) return unchecked('none of the configured apps exist in the worktree');

        // Everything the verdict depends on besides the commit itself.
        const fingerprint = JSON.stringify([appPaths, config.continiaRuleset ?? '', environment.bcVersion ?? '']);
        if (cache.has(worktree.baseSha, fingerprint)) {
          deps.logger.info(
            `base-check: main ${worktree.baseSha.slice(0, 9)} already compiled for another work item — skipping the deploy`,
          );
          record('ok', appPaths, { cached: true });
          return state;
        }

        deps.logger.info(
          `base-check: compiling ${appPaths.length} app(s) from main ${worktree.baseSha.slice(0, 9)} — ${appPaths.join(' → ')}`,
        );
        ctx.reportProgress?.('waiting for environment');
        state.outputs.verificationSetup ??= {};
        const setupArgs = {
          config,
          continiaCli: deps.continiaCli,
          logger: deps.logger,
          worktree,
          environment,
          signal: ctx.signal,
          cache: state.outputs.verificationSetup as VerificationSetupCache,
          logPrefix: 'base-check',
          onEnvironmentLive: (env: EnvironmentOutput) => {
            state.outputs.environment = env;
          },
        };
        const env = await ensureEnvironmentReady(setupArgs);
        await installSetupDependencies(setupArgs, env, appGraph, appPaths);

        ctx.reportProgress?.(`compiling ${appPaths.length} apps`);
        const round = await runVerificationRound({
          logger: deps.logger,
          continiaCli: deps.continiaCli,
          env,
          worktree,
          appPaths,
          codeunits: [],
          config,
          attempt: 0,
          signal: ctx.signal,
        });

        const red = round.output.deploy.filter((r) => !(r.compiled && r.published));
        failed = red.filter((r) => r.code !== undefined && BASE_BROKEN_DEPLOY_CODES.has(r.code));
        if (failed.length === 0) {
          if (red.length > 0) {
            const first = red[0]!;
            return unchecked(
              `could not deploy ${first.app}: ${first.code ?? '(no code)'} — an environment problem, not a statement about main`,
              appPaths,
            );
          }
          cache.put(worktree.baseSha, fingerprint);
          deps.logger.info(`base-check: main ${worktree.baseSha.slice(0, 9)} compiles`);
          record('ok', appPaths);
          return state;
        }
      } catch (err) {
        if (err instanceof CostExceededError || isAbortError(err) || ctx.signal.aborted) throw err;
        return unchecked(`could not run: ${err instanceof Error ? err.message : String(err)}`, appPaths);
      }

      // Main does not compile. Outside the try: this verdict must not be
      // swallowed as an environment fault.
      const apps = failed.map((r) => r.app);
      record('compile-failed', appPaths, {
        failures: failed.map((r) => ({
          app: r.app,
          ...(r.code !== undefined ? { code: r.code } : {}),
          ...(r.error !== undefined ? { error: r.error } : {}),
        })),
      });
      deps.logger.warn(
        `base-check: main ${worktree.baseSha.slice(0, 9)} does not compile (${apps.join(', ')}) — stopping before any coder spend`,
      );
      // The worktree holds nothing but the broken commit. Remove it and rewind,
      // so a retry branches from whatever main is by then.
      try {
        await deps.worktreeManager.removeWorktree({
          workItemId: state.workItemId,
          slug: state.slug,
          persistedWorktree: worktree,
        });
      } catch (err) {
        deps.logger.warn(`base-check: worktree removal failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      delete state.outputs.worktree;
      state.currentStage = 'worktree-setup';
      throw new BaseCheckFailedError(worktree.baseSha, apps);
    },
  };
}
