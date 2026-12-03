import { readFileSync } from 'fs';
import { join } from 'path';
import type { Stage } from '../pipeline/stage.ts';
import type { AppConfig, PipelineState, ReviewerOutput } from '../types/index.ts';
import type { AdoClient, PullRequestUpdater } from '../sdk/azure-devops-client.ts';
import { createUpdateDescriptionStage } from '../prfix/pr-description.ts';
import type { Logger } from '../utils/logger.ts';
import type { AgentRunner, CanUseToolFn } from '../pipeline/agent-stage.ts';
import type { PipelineContext } from '../pipeline/stage.ts';
import { createClaudeAgentRunner } from './claude-agent-runner.ts';
import type { ToolUsageCollector } from './tool-usage-collector.ts';
import {
  discoverTargetRepoSkills,
  discoverSkillsIn,
  mergeSkills,
  type DiscoveredSkill,
} from './skill-loader.ts';
import {
  createWorktreeManager,
  type WorktreeManager,
} from './worktree-manager.ts';
import { createContiniaCli, type ContiniaCli } from './continia-cli.ts';
import type { DiscoveredTestCodeunit } from '../utils/al-test-discovery.ts';
import { createAnalyzerStage, type AnalyzerStageDeps } from '../pipeline/stages/analyzer.ts';
import { createWorktreeSetupStage } from '../pipeline/stages/worktree-setup.ts';
import { createEnvProvisionStage } from '../pipeline/stages/env-provision.ts';
import { createBaseCheckStage } from '../pipeline/stages/base-check.ts';
import { createBuildAndTestStage } from '../pipeline/stages/build-and-test.ts';
import { createCoderStage } from '../pipeline/stages/coder.ts';
import { createFixFindingsStage } from '../pipeline/stages/fix-findings.ts';
import { createVerifyGateStage } from '../pipeline/stages/_verify-gate.ts';
import { createTestAuthorStage } from '../pipeline/stages/test-author.ts';
import { createReviewerStage, REVIEW_AXES } from '../pipeline/stages/reviewer.ts';
import { revisionLoop } from '../pipeline/revision-loop.ts';
import { createDraftPrCreatorStage } from '../pipeline/stages/draft-pr-creator.ts';
import { createFinalReviewStage } from '../pipeline/stages/final-review.ts';
import { createWorktreeTeardownStage } from '../pipeline/stages/worktree-teardown.ts';
import type { SuggestionGit } from '../suggestions/suggestion-git.ts';
import type { SuggestionMode } from '../suggestions/input.ts';
import { buildApplySuggestionPrompt } from '../suggestions/prompt.ts';
import {
  createApplyFixesStage,
  createPushSuggestionsStage,
  createStackedPrStage,
  createSuggestionWorktreeStage,
} from '../pipeline/stages/suggestions.ts';
import type { PrFixConfig } from '../prfix/config.ts';
import { createFixCommentsStage } from '../prfix/fix-comments.ts';
import { ninjaFactoryFor } from '../prfix/fix-pr.ts';
import type { NinjaClient } from '../prfix/ninja.ts';
import type { PrFixGit } from '../prfix/prfix-git.ts';
import {
  createPrCommentStage,
  createPrIntakeStage,
  createPrWorktreeStage,
  createPushRebasedStage,
  createRebaseStage,
  createRenumberStage,
  createReplyThreadsStage,
} from '../prfix/stages.ts';

const ANALYZER_PROMPT_PATH = `${import.meta.dir}/../prompts/analyzer.md`;
const CODER_PROMPT_PATH = `${import.meta.dir}/../prompts/coder.md`;
const CODER_PLANNER_PROMPT_PATH = `${import.meta.dir}/../prompts/coder-planner.md`;
const TEST_AUTHOR_PROMPT_PATH = `${import.meta.dir}/../prompts/test-author.md`;
const TEST_PLANNER_PROMPT_PATH = `${import.meta.dir}/../prompts/test-planner.md`;
const TEST_FIXER_PROMPT_PATH = `${import.meta.dir}/../prompts/test-fixer.md`;
const FIX_FINDINGS_PROMPT_PATH = `${import.meta.dir}/../prompts/fix-findings.md`;
const REVIEWER_SHARED_PROMPT_PATH = `${import.meta.dir}/../prompts/reviewer-shared.md`;
const DRAFT_PR_DESCRIPTION_PROMPT_PATH = `${import.meta.dir}/../prompts/draft-pr-description.md`;
const PR_MESSAGE_PROMPT_PATH = `${import.meta.dir}/../prompts/pr-message.md`;
const APPLY_SUGGESTIONS_PROMPT_PATH = `${import.meta.dir}/../prompts/apply-suggestions.md`;
const REBASE_RESOLVER_PROMPT_PATH = `${import.meta.dir}/../prompts/rebase-resolver.md`;
const FIX_COMMENTS_PROMPT_PATH = `${import.meta.dir}/../prompts/fix-comments.md`;
const REVIEWER_AXIS_PROMPT_PATHS: Record<typeof REVIEW_AXES[number], string> = {
  'safety-correctness': `${import.meta.dir}/../prompts/reviewers/safety-correctness.md`,
  'performance': `${import.meta.dir}/../prompts/reviewers/performance.md`,
  'code-structure': `${import.meta.dir}/../prompts/reviewers/code-structure.md`,
  'naming-style': `${import.meta.dir}/../prompts/reviewers/naming-style.md`,
  'security': `${import.meta.dir}/../prompts/reviewers/security.md`,
  'integration': `${import.meta.dir}/../prompts/reviewers/integration.md`,
};

export interface PipelineBuilderDeps {
  config: AppConfig;
  logger: Logger;
  ado: AdoClient;
  /** Per-job tool-usage collector, handed to the default runner. */
  collector?: ToolUsageCollector;
  /** Optional runner override. Defaults to `createClaudeAgentRunner`. */
  runner?: AgentRunner;
  /** Optional worktree-manager override. Defaults to `createWorktreeManager`. */
  worktreeManager?: WorktreeManager;
  /** Optional ContiniaCli override. Defaults to `createContiniaCli` (real spawns). */
  continiaCli?: ContiniaCli;
  /** Optional test-fixer prompt body override. */
  testFixerPromptTemplate?: string;
  /** Test override: inject a fake AL test-codeunit discovery so build-and-test doesn't scan disk. */
  discoverTestCodeunits?: (
    worktreePath: string,
    testAppPaths: string[],
  ) => Promise<DiscoveredTestCodeunit[]>;
  /** Optional skill-list override. Defaults to `discoverTargetRepoSkills(config.targetRepoPath)`. */
  discoveredSkills?: DiscoveredSkill[];
  /** Optional analyzer prompt body override. */
  analyzerPromptTemplate?: string;
  /** Optional coder prompt body override. */
  coderPromptTemplate?: string;
  /** Optional code-planner prompt body override (plan step). */
  coderPlannerPromptTemplate?: string;
  /** Optional fix-findings prompt body override (revision rounds 2+). */
  fixFindingsPromptTemplate?: string;
  /** Optional test-author prompt body override. */
  testAuthorPromptTemplate?: string;
  /** Optional test-planner prompt body override (plan step). */
  testPlannerPromptTemplate?: string;
  /** Optional reviewer shared-prompt body override. */
  reviewerSharedPromptTemplate?: string;
  /** Optional per-axis reviewer prompt body overrides. Default reads from src/prompts/reviewers/*.md. */
  reviewerAxisPromptTemplates?: Record<typeof REVIEW_AXES[number], string>;
  /** Optional canUseTool override for the analyzer. */
  canUseTool?: CanUseToolFn;
  /** Test override: inject a fake HEAD-sha reader so coder/test-author don't spawn git. */
  getCurrentHeadSha?: (worktreePath: string) => Promise<string>;
  /** Test override: inject a fake worktree resetter so coder/test-author don't spawn git. */
  resetWorktree?: (worktreePath: string, baselineSha: string) => Promise<void>;
  /** Optional draft-PR description template override. Default reads from src/prompts/draft-pr-description.md. */
  prDescriptionTemplate?: string;
  /** Optional PR-message prompt body override. Default reads from src/prompts/pr-message.md. */
  prMessagePromptTemplate?: string;
  /** Optional pushBranch override for the draft-PR creator. Defaults to a real `git push origin <branch>` call. */
  pushBranch?: (branch: string, cwd: string) => Promise<void>;
  /** Optional WI-context fetcher for the analyzer (the experiment harness filters replayed comments). */
  fetchWiContext?: AnalyzerStageDeps['fetchWiContext'];
}

/**
 * The six-axis reviewer with its shipped prompts. Exported so the experiment
 * harness can run a *referee* review on the baseline config — a variant that
 * cheapens the reviewer cannot be trusted to grade its own output.
 */
export function createDefaultReviewerStage(deps: {
  config: AppConfig;
  runner: AgentRunner;
  sharedPromptTemplate?: string;
  axisPromptTemplates?: Record<typeof REVIEW_AXES[number], string>;
  label?: 'reviewer' | 'final-review';
}): Stage {
  // Object.fromEntries types as Record<string, string>; cast is safe because
  // the source array is REVIEW_AXES — the same union the cast widens to.
  const axisPromptTemplates =
    deps.axisPromptTemplates ??
    (Object.fromEntries(
      REVIEW_AXES.map((axis) => [axis, readFileSync(REVIEWER_AXIS_PROMPT_PATHS[axis], 'utf-8')]),
    ) as Record<typeof REVIEW_AXES[number], string>);
  return createReviewerStage({
    config: deps.config,
    runner: deps.runner,
    maxTurnsPerAxis: deps.config.reviewerMaxTurns,
    sharedPromptTemplate:
      deps.sharedPromptTemplate ?? readFileSync(REVIEWER_SHARED_PROMPT_PATH, 'utf-8'),
    axisPromptTemplates,
    ...(deps.label ? { label: deps.label } : {}),
  });
}

/**
 * Builds the full Plan 5 stage chain:
 *   [analyzer, worktree-setup, env-provision, base-check, revisionLoop(coder | fix-findings, verify, reviewer, onExhausted), test-author, build-and-test, final-review, draft-pr-creator, worktree-teardown]
 *
 * On exhaustion of the revision loop (reviewer rejected `maxRevisions` times),
 * onExhausted throws, the orchestrator records a terminalError, and the
 * processor (separately) posts the reviewer findings as a WI comment and
 * adds the blocked tag. On all failure paths (analyzer reject, coder/test-author
 * error, reviewer exhaustion, draft-PR creation failure), worktree teardown is
 * intentionally NOT run — humans inspect what the agent left behind.
 *
 * Production callers (CLI → processor) use the defaults; tests inject mocks via the
 * optional override fields.
 */
/**
 * Marker embedded in the revision loop's exhaustion error. The processor keys
 * its reviewer-findings comment on this instead of merely "reviewer output
 * exists", so a later-stage failure (e.g. a draft-PR 404) can no longer be
 * mislabelled as a reviewer rejection.
 */
export const REVISION_LOOP_EXHAUSTED = 'exhausted revision loop';

export function buildPipeline(deps: PipelineBuilderDeps): Stage[] {
  const runner =
    deps.runner ??
    createClaudeAgentRunner({ config: deps.config, logger: deps.logger, ...(deps.collector ? { collector: deps.collector } : {}) });
  const worktreeManager =
    deps.worktreeManager ?? createWorktreeManager({ config: deps.config });
  const continiaCli =
    deps.continiaCli ??
    createContiniaCli({ config: deps.config, onRetry: (message) => deps.logger.warn(message) });
  const discoveredSkills =
    deps.discoveredSkills ??
    mergeSkills(
      discoverTargetRepoSkills(deps.config.targetRepoPath),
      deps.config.skillsSourceDir
        ? discoverSkillsIn(join(deps.config.skillsSourceDir, 'skills'))
        : [],
    );
  const analyzerPromptTemplate =
    deps.analyzerPromptTemplate ?? readFileSync(ANALYZER_PROMPT_PATH, 'utf-8');
  const coderPromptTemplate =
    deps.coderPromptTemplate ?? readFileSync(CODER_PROMPT_PATH, 'utf-8');
  const coderPlannerPromptTemplate =
    deps.coderPlannerPromptTemplate ?? readFileSync(CODER_PLANNER_PROMPT_PATH, 'utf-8');
  const testAuthorPromptTemplate =
    deps.testAuthorPromptTemplate ??
    readFileSync(TEST_AUTHOR_PROMPT_PATH, 'utf-8');
  const testPlannerPromptTemplate =
    deps.testPlannerPromptTemplate ?? readFileSync(TEST_PLANNER_PROMPT_PATH, 'utf-8');
  const testFixerPromptTemplate =
    deps.testFixerPromptTemplate ?? readFileSync(TEST_FIXER_PROMPT_PATH, 'utf-8');
  const fixFindingsPromptTemplate =
    deps.fixFindingsPromptTemplate ?? readFileSync(FIX_FINDINGS_PROMPT_PATH, 'utf-8');
  const prDescriptionTemplate =
    deps.prDescriptionTemplate ?? readFileSync(DRAFT_PR_DESCRIPTION_PROMPT_PATH, 'utf-8');
  const prMessagePromptTemplate =
    deps.prMessagePromptTemplate ?? readFileSync(PR_MESSAGE_PROMPT_PATH, 'utf-8');

  const coder = createCoderStage({
    config: deps.config,
    runner,
    promptTemplate: coderPromptTemplate,
    plannerPromptTemplate: coderPlannerPromptTemplate,
    discoveredSkills,
    getCurrentHeadSha: deps.getCurrentHeadSha,
    resetWorktree: deps.resetWorktree,
  });

  const fixFindings = createFixFindingsStage({
    config: deps.config,
    runner,
    promptTemplate: fixFindingsPromptTemplate,
    discoveredSkills,
    getCurrentHeadSha: deps.getCurrentHeadSha,
    resetWorktree: deps.resetWorktree,
  });

  // No in-loop verification without an environment — SKIP_BUILD_TEST removes
  // env-provision, so there is nothing to deploy to.
  const verify = deps.config.skipBuildTest
    ? undefined
    : createVerifyGateStage({
        config: deps.config,
        continiaCli,
        runner,
        logger: deps.logger,
        fixerPromptTemplate: testFixerPromptTemplate,
        discoveredSkills,
        getCurrentHeadSha: deps.getCurrentHeadSha,
        resetWorktree: deps.resetWorktree,
        discoverTestCodeunits: deps.discoverTestCodeunits,
      });

  const reviewer = createDefaultReviewerStage({
    config: deps.config,
    runner,
    ...(deps.reviewerSharedPromptTemplate !== undefined
      ? { sharedPromptTemplate: deps.reviewerSharedPromptTemplate }
      : {}),
    ...(deps.reviewerAxisPromptTemplates !== undefined
      ? { axisPromptTemplates: deps.reviewerAxisPromptTemplates }
      : {}),
  });

  const buildAndTest = deps.config.skipBuildTest
    ? undefined
    : createBuildAndTestStage({
        config: deps.config,
        continiaCli,
        runner,
        logger: deps.logger,
        fixerPromptTemplate: testFixerPromptTemplate,
        discoveredSkills,
        getCurrentHeadSha: deps.getCurrentHeadSha,
        resetWorktree: deps.resetWorktree,
        discoverTestCodeunits: deps.discoverTestCodeunits,
      });

  const finalReview = createFinalReviewStage({
    config: deps.config,
    reviewer: createDefaultReviewerStage({
      config: deps.config,
      runner,
      label: 'final-review',
      ...(deps.reviewerSharedPromptTemplate !== undefined
        ? { sharedPromptTemplate: deps.reviewerSharedPromptTemplate }
        : {}),
      ...(deps.reviewerAxisPromptTemplates !== undefined
        ? { axisPromptTemplates: deps.reviewerAxisPromptTemplates }
        : {}),
    }),
    fixFindings,
    ...(buildAndTest ? { buildAndTest } : {}),
    ...(deps.getCurrentHeadSha ? { getCurrentHeadSha: deps.getCurrentHeadSha } : {}),
    ...(deps.resetWorktree ? { resetWorktree: deps.resetWorktree } : {}),
  });

  return [
    createAnalyzerStage({
      config: deps.config,
      ado: deps.ado,
      runner,
      discoveredSkills,
      promptTemplate: analyzerPromptTemplate,
      canUseTool: deps.canUseTool,
      fetchWiContext: deps.fetchWiContext,
    }),
    createWorktreeSetupStage({ worktreeManager, config: deps.config }),
    ...(deps.config.skipBuildTest
      ? []
      : [
          createEnvProvisionStage({
            config: deps.config,
            continiaCli,
            logger: deps.logger,
          }),
          // Before any coder spend: does main itself compile?
          ...((deps.config.baseCheckAppPaths ?? []).length > 0
            ? [
                createBaseCheckStage({
                  config: deps.config,
                  continiaCli,
                  worktreeManager,
                  logger: deps.logger,
                  ...(deps.getCurrentHeadSha ? { getCurrentHeadSha: deps.getCurrentHeadSha } : {}),
                }),
              ]
            : []),
        ]),
    revisionLoop({
      name: 'revision-loop',
      initialProducer: coder,
      reviseProducer: fixFindings,
      ...(verify ? { verify } : {}),
      reviewer,
      maxAttempts: deps.config.maxRevisions,
      isApproved: (state) => {
        const review = state.outputs.reviewer as ReviewerOutput | undefined;
        return review?.approved === true;
      },
      onExhausted: async (_state: PipelineState, _ctx: PipelineContext): Promise<PipelineState> => {
        throw new Error(
          `reviewer rejected ${deps.config.maxRevisions} times — ${REVISION_LOOP_EXHAUSTED}`,
        );
      },
    }),
    createTestAuthorStage({
      config: deps.config,
      runner,
      promptTemplate: testAuthorPromptTemplate,
      plannerPromptTemplate: testPlannerPromptTemplate,
      discoveredSkills,
      getCurrentHeadSha: deps.getCurrentHeadSha,
      resetWorktree: deps.resetWorktree,
    }),
    ...(buildAndTest ? [buildAndTest] : []),
    // Disabled (config.finalReviewMinLines unset) it records a skip and costs nothing.
    finalReview,
    createDraftPrCreatorStage({
      config: deps.config,
      ado: deps.ado,
      prDescriptionTemplate,
      // The nested `pr-message` step: writes title + bullets from the branch
      // diff, the way the team's fw-step4-pullRequest command does by hand.
      runner,
      prMessagePromptTemplate,
      pushBranch: deps.pushBranch,
      // Read-only here: used solely to fetch the environment login for the
      // description's Test Environment block.
      continiaCli,
    }),
    createWorktreeTeardownStage({
      worktreeManager,
      logger: deps.logger,
    }),
  ];
}

export interface SuggestionPipelineDeps {
  config: AppConfig;
  logger: Logger;
  ado: AdoClient;
  git: SuggestionGit;
  collector?: ToolUsageCollector;
  runner?: AgentRunner;
  discoveredSkills?: DiscoveredSkill[];
  /** System-prompt append override. Default reads src/prompts/apply-suggestions.md. */
  promptTemplate?: string;
}

/**
 * apply-suggestions: [suggestion-worktree, apply-fixes, push-suggestions,
 * (pr) create-stacked-pr]. The fixes were verified by al-mutation on a BC
 * environment, so there is no analyzer, reviewer, test-author or
 * build-and-test. Worktree removal runs in the caller's finally, because the
 * orchestrator stops at the first failing stage.
 */
export function buildSuggestionPipeline(deps: SuggestionPipelineDeps, mode: SuggestionMode): Stage[] {
  const runner = deps.runner ?? createClaudeAgentRunner({ config: deps.config, logger: deps.logger, ...(deps.collector ? { collector: deps.collector } : {}) });
  const fixFindings = createFixFindingsStage({
    config: deps.config,
    runner,
    promptTemplate: deps.promptTemplate ?? readFileSync(APPLY_SUGGESTIONS_PROMPT_PATH, 'utf-8'),
    discoveredSkills: deps.discoveredSkills ?? discoverTargetRepoSkills(deps.config.targetRepoPath),
    buildPrompt: buildApplySuggestionPrompt,
    getCurrentHeadSha: (p) => deps.git.headSha(p),
    resetWorktree: (p, sha) => deps.git.resetHard(p, sha),
  });
  return [
    createSuggestionWorktreeStage({ git: deps.git }),
    createApplyFixesStage({ git: deps.git, fixFindings }),
    createPushSuggestionsStage({ git: deps.git }),
    ...(mode === 'pr' ? [createStackedPrStage({ ado: deps.ado })] : []),
  ];
}

export interface PrFixPipelineDeps {
  prfix: PrFixConfig;
  logger: Logger;
  ado: AdoClient;
  git: PrFixGit;
  continiaCli?: ContiniaCli;
  runner?: AgentRunner;
  /** Resolver prompt override. Default reads src/prompts/rebase-resolver.md. */
  resolverPromptTemplate?: string;
  /** Test-fixer prompt override (build-and-test needs one; with no fix budget it is never sent). */
  testFixerPromptTemplate?: string;
  /** Skill-list override. Defaults to the target repo's skills merged with SKILLS_SOURCE_DIR's. */
  discoveredSkills?: DiscoveredSkill[];
  /** Test override: AL test-codeunit discovery. */
  discoverTestCodeunits?: PipelineBuilderDeps['discoverTestCodeunits'];
  /** `--keep-env`: the environment outlives the run, so pr-comment links it. */
  keepEnv?: boolean;
  /**
   * Object ID Ninja client factory for renumber-collisions. Each call must
   * return a fresh client (the stage closes the one it gets). Default: a lazily
   * connecting client from `prfix.ninjaCommand` / `prfix.ninjaCallTimeoutMs`.
   */
  ninja?: () => NinjaClient;
  /** Dashboard mode: omit `push-rebased` and `pr-comment`; `approvePrFix` runs them later. */
  holdBeforePush?: boolean;
  /**
   * A job with chosen comment threads: `fix-comments` runs after
   * `renumber-collisions`, and the gate stages are `costFree` so a fixer call
   * that crossed the cap is still verified (they make no LLM call at
   * `maxTestFixAttempts: 0`).
   */
  commentJob?: boolean;
  /** fix-comments prompt override. Default reads src/prompts/fix-comments.md. */
  fixCommentsPromptTemplate?: string;
}

/** The push and the success comment: the CLI pipeline's tail. */
function buildPrFixPushStages(deps: Pick<PrFixPipelineDeps, 'ado' | 'git' | 'keepEnv'>): Stage[] {
  return [createPushRebasedStage({ git: deps.git }), createPrCommentStage({ ado: deps.ado, keepEnv: deps.keepEnv ?? false })];
}

/**
 * What `approvePrFix` runs: `[push-rebased, pr-comment, reply-threads]`.
 * `reply-threads` runs only for a pushed comment job (its `canRun`).
 */
export function buildPrFixFinishStages(deps: Pick<PrFixPipelineDeps, 'ado' | 'git' | 'keepEnv'>): Stage[] {
  return [
    ...buildPrFixPushStages(deps),
    createReplyThreadsStage({ ado: deps.ado }),
    // Only a client that can write a PR's text gets the stage (the CLI's and the watcher's do).
    ...('updatePullRequest' in deps.ado
      ? [createUpdateDescriptionStage({ ado: deps.ado as AdoClient & PullRequestUpdater })]
      : []),
  ];
}

function prFixSkills(deps: PrFixPipelineDeps): DiscoveredSkill[] {
  const config = deps.prfix.app;
  return (
    deps.discoveredSkills ??
    mergeSkills(
      discoverTargetRepoSkills(config.targetRepoPath),
      config.skillsSourceDir ? discoverSkillsIn(join(config.skillsSourceDir, 'skills')) : [],
    )
  );
}

/**
 * `[env-provision, build-and-test]`, or nothing under SKIP_BUILD_TEST.
 * build-and-test runs with no fix budget whatever the config says. With
 * `costFree` both may run past the cost cap.
 */
function buildPrFixGateStages(deps: PrFixPipelineDeps, runner: AgentRunner, costFree: boolean): Stage[] {
  const config = deps.prfix.app;
  if (config.skipBuildTest) return [];
  const continiaCli = deps.continiaCli ?? createContiniaCli({ config, onRetry: (message) => deps.logger.warn(message) });
  const stages = [
    createEnvProvisionStage({ config, continiaCli, logger: deps.logger }),
    createBuildAndTestStage({
      config: { ...config, maxTestFixAttempts: 0 },
      continiaCli,
      runner,
      logger: deps.logger,
      fixerPromptTemplate: deps.testFixerPromptTemplate ?? readFileSync(TEST_FIXER_PROMPT_PATH, 'utf-8'),
      discoveredSkills: prFixSkills(deps),
      ...(deps.discoverTestCodeunits ? { discoverTestCodeunits: deps.discoverTestCodeunits } : {}),
    }),
  ];
  return costFree ? stages.map((s) => ({ ...s, costFree: true })) : stages;
}

function buildFixCommentsStageFor(deps: PrFixPipelineDeps, runner: AgentRunner): Stage {
  return createFixCommentsStage({
    prfix: deps.prfix,
    git: deps.git,
    runner,
    promptTemplate: deps.fixCommentsPromptTemplate ?? readFileSync(FIX_COMMENTS_PROMPT_PATH, 'utf-8'),
    discoveredSkills: prFixSkills(deps),
  });
}

/**
 * fix-pr: [pr-intake, pr-worktree, rebase-onto-target, renumber-collisions,
 * (fix-comments), (env-provision, build-and-test), push-rebased, pr-comment].
 * Renumbering runs before the gate, so it compiles the renumbered tree.
 * build-and-test runs with no fix budget whatever the config says: the PR is
 * rebased, not rewritten, so a red gate means no push. `fix-comments` and the
 * `costFree` gate exist only with `commentJob`; without it the list is the
 * rebase-only pipeline. Worktree and environment cleanup run in `fixPr`'s
 * finally, because the orchestrator stops at the first failing stage.
 */
export function buildPrFixPipeline(deps: PrFixPipelineDeps): Stage[] {
  const config = deps.prfix.app;
  const runner = deps.runner ?? createClaudeAgentRunner({ config, logger: deps.logger });
  const commentJob = deps.commentJob === true;
  return [
    createPrIntakeStage({ ado: deps.ado }),
    createPrWorktreeStage({ git: deps.git }),
    createRebaseStage({
      git: deps.git,
      prfix: deps.prfix,
      runner,
      promptTemplate: deps.resolverPromptTemplate ?? readFileSync(REBASE_RESOLVER_PROMPT_PATH, 'utf-8'),
    }),
    createRenumberStage({ git: deps.git, prfix: deps.prfix, ninja: deps.ninja ?? ninjaFactoryFor(deps.prfix) }),
    ...(commentJob ? [buildFixCommentsStageFor(deps, runner)] : []),
    ...buildPrFixGateStages(deps, runner, commentJob),
    ...(deps.holdBeforePush ? [] : commentJob ? buildPrFixFinishStages(deps) : buildPrFixPushStages(deps)),
  ];
}

/** One "Fix and run again" round for `retryPrFix`: `[fix-comments, env-provision, build-and-test]`, the gate `costFree`. */
export function buildPrFixRoundStages(deps: PrFixPipelineDeps): Stage[] {
  const runner = deps.runner ?? createClaudeAgentRunner({ config: deps.prfix.app, logger: deps.logger });
  return [buildFixCommentsStageFor(deps, runner), ...buildPrFixGateStages(deps, runner, true)];
}
