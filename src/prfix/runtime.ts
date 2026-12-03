import { readFileSync } from 'fs';
import { join } from 'path';
import type { Stage } from '../pipeline/stage.ts';
import { createClaudeAgentRunner } from '../services/claude-agent-runner.ts';
import type { PipelineState } from '../types/index.ts';
import { proposeDescription as proposeDescriptionFor, type ProposeDescriptionDeps } from './pr-description.ts';
import { createAdoClient } from '../sdk/azure-devops-client.ts';
import { createContiniaCli } from '../services/continia-cli.ts';
import { buildPrFixFinishStages, buildPrFixPipeline, buildPrFixRoundStages } from '../services/pipeline-builder.ts';
import { PipelineStateStore } from '../state/state-store.ts';
import type { GitLock } from '../utils/git-lock.ts';
import type { Logger } from '../utils/logger.ts';
import type { PrFixConfig } from './config.ts';
import { ninjaFactoryFor, type FixPrDeps } from './fix-pr.ts';
import { createPrFixGit } from './prfix-git.ts';

/** What every fix-pr run of one process shares; the per-run fields come from the caller. */
export type PrFixSharedDeps = Pick<
  FixPrDeps,
  'prfix' | 'logger' | 'ado' | 'git' | 'continiaCli' | 'store' | 'ninja' | 'proposeDescription'
>;

const PR_DESCRIPTION_PROMPT_PATH = `${import.meta.dir}/../prompts/pr-description.md`;

export interface PrFixRuntime {
  deps: PrFixSharedDeps;
  /**
   * The fix-pr pipeline; with `holdBeforePush` it stops before `push-rebased`,
   * with `commentJob` it runs `fix-comments` before a `costFree` gate.
   */
  pipeline(opts: { keepEnv: boolean; holdBeforePush?: boolean; commentJob?: boolean }): Stage[];
  /** `[fix-comments, env-provision, build-and-test]`, for `retryPrFix`. */
  roundStages(): Stage[];
  /** `[push-rebased, pr-comment, reply-threads]`, for `approvePrFix`. */
  finishStages(opts: { keepEnv: boolean }): Stage[];
}

/**
 * Builds the fix-pr dependencies the same way for the `fix-pr` CLI and the
 * watcher's dashboard worker, so the two cannot drift. One Ninja factory serves
 * the stage and the release of unpushed IDs; every call is a fresh client,
 * since the stage closes its own. State lives in `<stateDir>/prfix`.
 */
export function createPrFixRuntime(args: { prfix: PrFixConfig; logger: Logger; gitLock?: GitLock }): PrFixRuntime {
  const { prfix, logger } = args;
  const config = prfix.app;
  const ado = createAdoClient(config);
  const git = createPrFixGit({ config, logger, ...(args.gitLock ? { gitLock: args.gitLock } : {}) });
  const continiaCli = createContiniaCli({ config, onRetry: (message) => logger.warn(message) });
  const ninja = ninjaFactoryFor(prfix);
  const store = new PipelineStateStore(join(config.stateDir, 'prfix'));
  // The runner and the prompt are made on first use: most runs never reach a green comment hold.
  let describe: ProposeDescriptionDeps | undefined;
  const proposeDescription =
    prfix.descriptionCheck === false
      ? undefined
      : (state: PipelineState) => {
          describe ??= {
            prfix,
            runner: createClaudeAgentRunner({ config, logger }),
            ado,
            git,
            logger,
            promptTemplate: readFileSync(PR_DESCRIPTION_PROMPT_PATH, 'utf-8'),
          };
          return proposeDescriptionFor(describe, state);
        };
  return {
    deps: { prfix, logger, ado, git, continiaCli, store, ninja, ...(proposeDescription ? { proposeDescription } : {}) },
    pipeline: ({ keepEnv, holdBeforePush, commentJob }) =>
      buildPrFixPipeline({
        prfix,
        logger,
        ado,
        git,
        continiaCli,
        keepEnv,
        ninja,
        ...(holdBeforePush ? { holdBeforePush } : {}),
        ...(commentJob ? { commentJob } : {}),
      }),
    // keepEnv only matters to pr-comment, which a round does not run.
    roundStages: () => buildPrFixRoundStages({ prfix, logger, ado, git, continiaCli, keepEnv: false, ninja }),
    finishStages: ({ keepEnv }) => buildPrFixFinishStages({ ado, git, keepEnv }),
  };
}
