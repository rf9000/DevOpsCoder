import { z } from 'zod';
import type { AppConfig, EffortLevel } from '../types/index.ts';

/** '1' | 'true' | 'yes' | 'on' (case-insensitive) → true; blank/unset → default. */
const boolFlag = (defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === '') return defaultValue;
      return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
    });

/** The SDK's `EffortLevel`. Blank reads as unset (the SDK default). */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const effortVar = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim().toLowerCase()))
  .pipe(z.enum(EFFORT_LEVELS).optional());

/**
 * Env-var suffix for each reviewer axis. Kept as a literal here rather than
 * imported from the reviewer stage so config does not depend on a stage
 * module; a test pins it to `REVIEW_AXES`.
 */
export const REVIEWER_AXIS_ENV_SUFFIX = {
  'safety-correctness': 'SAFETY_CORRECTNESS',
  'performance': 'PERFORMANCE',
  'code-structure': 'CODE_STRUCTURE',
  'naming-style': 'NAMING_STYLE',
  'security': 'SECURITY',
  'integration': 'INTEGRATION',
} as const;

const axisVars = Object.fromEntries(
  Object.values(REVIEWER_AXIS_ENV_SUFFIX).flatMap((suffix) => [
    [`CLAUDE_MODEL_REVIEWER_${suffix}`, z.string().optional()],
    [`CLAUDE_EFFORT_REVIEWER_${suffix}`, effortVar],
  ]),
) as Record<string, z.ZodTypeAny>;

const envSchema = z.object({
  ...axisVars,
  AZURE_DEVOPS_PAT: z.string().min(1, 'AZURE_DEVOPS_PAT is required'),
  AZURE_DEVOPS_ORG: z.string().min(1, 'AZURE_DEVOPS_ORG is required'),
  AZURE_DEVOPS_PROJECT: z.string().min(1, 'AZURE_DEVOPS_PROJECT is required'),
  ADO_REPOSITORY_NAME: z.string().min(1, 'ADO_REPOSITORY_NAME is required'),
  TARGET_REPO_PATH: z.string().min(1, 'TARGET_REPO_PATH is required'),
  WORKTREE_BASE: z.string().min(1, 'WORKTREE_BASE is required'),
  TRIGGER_TAG: z.string().default('agent implement'),
  BLOCKED_TAG: z.string().default('agent-blocked'),
  NEED_INPUT_TAG: z.string().default('need-input'),
  POLL_INTERVAL_MINUTES: z.coerce.number().default(5),
  CONCURRENCY: z.coerce.number().default(1),
  MAX_REVISIONS: z.coerce.number().default(3),
  MAX_REJECT_CYCLES: z.coerce.number().default(3),
  CODER_MAX_TURNS: z.coerce.number().default(80),
  // Narrower task than the coder's — a bounded list of findings against an
  // existing diff — but AL fixes sprawl, so the fallback is the coder's budget
  // rather than a smaller guess.
  FIX_FINDINGS_MAX_TURNS: z.coerce.number().int().positive().optional(),
  FIX_COMMENTS_MAX_TURNS: z.coerce.number().int().positive().optional(),
  // The reviewer fans out to six axes and each explores the worktree with
  // Bash/Grep before reporting. 30 was a hardcoded literal with no knob, and a
  // safety-correctness axis blew through it on a real AL repo, failing the
  // whole revision loop with no way to retune without a rebuild.
  REVIEWER_MAX_TURNS: z.coerce.number().int().positive().default(50),
  TEST_AUTHOR_MAX_TURNS: z.coerce.number().default(50),
  MAX_COST_USD_PER_WI: z.coerce.number().positive('MAX_COST_USD_PER_WI must be > 0'),
  STAGE_TIMEOUT_MS_ANALYZER: z.coerce.number().int().positive().default(300_000),
  STAGE_TIMEOUT_MS_CODER: z.coerce.number().int().positive().default(1_800_000),
  STAGE_TIMEOUT_MS_FIX_FINDINGS: z.coerce.number().int().positive().optional(),
  STAGE_TIMEOUT_MS_REVIEWER: z.coerce.number().int().positive().default(900_000),
  STAGE_TIMEOUT_MS_REVISION_LOOP: z.coerce.number().int().positive().optional(),
  STAGE_TIMEOUT_MS_ENV_PROVISION: z.coerce.number().int().positive().default(300_000),
  STAGE_TIMEOUT_MS_VERIFY_PASS: z.coerce.number().int().positive().default(900_000),
  STAGE_TIMEOUT_MS_BUILD_AND_TEST: z.coerce.number().int().positive().optional(),
  CONTINIA_CLI_PATH: z.string().default('.tools/continia.exe'),
  // Port of the internal control API (dashboard sign-in). Unset or blank: no server.
  CONTROL_PORT: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(1).max(65535).optional(),
  ),
  CONTINIA_ENV_PROFILE_ID: z.string().default(''),
  CONTINIA_ENV_LOCALIZATION: z.string().default('base'),
  CONTINIA_API_TOKEN: z.string().default(''),
  // Unset → api-token when a token is set, else azure-ad (the session saved by
  // `continia auth login`). Blank reads as unset.
  CONTINIA_AUTH_METHOD: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim().toLowerCase()))
    .pipe(z.enum(['api-token', 'azure-ad']).optional()),
  CONTINIA_APP_PATHS: z.string().default(''),
  CONTINIA_TEST_APP_PATHS: z.string().optional(),
  SKIP_BUILD_TEST: boolFlag(false),
  TEST_SELECTION: z.enum(['changed', 'related', 'all']).default('related'),
  CONTINIA_MAX_TEST_CODEUNITS: z.coerce.number().int().nonnegative().default(25),
  MAX_TEST_FIX_ATTEMPTS: z.coerce.number().int().nonnegative().default(2),
  // Separate from, and smaller than, MAX_TEST_FIX_ATTEMPTS on purpose. Sharing
  // that key would make the worst case MAX_REVISIONS x MAX_TEST_FIX_ATTEMPTS
  // fix calls inside the loop, on top of the final gate's own budget.
  MAX_INLOOP_FIX_ATTEMPTS: z.coerce.number().int().nonnegative().default(1),
  CONTINIA_TEST_TIMEOUT_S: z.coerce.number().int().positive().default(600),
  STAGE_TIMEOUT_MS_TEST_AUTHOR: z.coerce.number().int().positive().default(1_200_000),
  // Push + the nested `pr-message` LLM call + the ADO calls. The push and the
  // API calls alone fit in two minutes; the message step is what sizes this.
  STAGE_TIMEOUT_MS_DRAFT_PR_CREATOR: z.coerce.number().int().positive().default(600_000),
  STAGE_TIMEOUT_MS_WORKTREE_SETUP: z.coerce.number().int().positive().default(60_000),
  STAGE_TIMEOUT_MS_WORKTREE_TEARDOWN: z.coerce.number().int().positive().default(60_000),
  CLAUDE_MODEL: z.string().default('claude-opus-4-7'),
  // Per-step model overrides. Blank/unset → CLAUDE_MODEL. CLAUDE_MODEL_PLANNING
  // is the one-knob default for both plan steps; naming any plan model is what
  // turns the plan-then-write split on (see src/utils/model-selection.ts).
  CLAUDE_MODEL_PLANNING: z.string().optional(),
  CLAUDE_MODEL_ANALYZER: z.string().optional(),
  CLAUDE_MODEL_CODER_PLAN: z.string().optional(),
  CLAUDE_MODEL_CODER: z.string().optional(),
  CLAUDE_MODEL_REVIEWER: z.string().optional(),
  CLAUDE_MODEL_TEST_AUTHOR_PLAN: z.string().optional(),
  CLAUDE_MODEL_TEST_AUTHOR: z.string().optional(),
  CLAUDE_MODEL_TEST_FIXER: z.string().optional(),
  CLAUDE_MODEL_FIX_FINDINGS: z.string().optional(),
  CLAUDE_MODEL_REBASE_RESOLVER: z.string().optional(),
  CLAUDE_MODEL_FIX_COMMENTS: z.string().optional(),
  // The PR-message step (nested in draft-pr-creator) reads one diff and writes
  // a title plus a handful of bullets — a cheap model is usually the right one.
  CLAUDE_MODEL_PR_MESSAGE: z.string().optional(),
  // Per-step reasoning effort, passed to the SDK as `effort`. Unset → the SDK
  // default. Same step set and fallback order as the model vars, with
  // CLAUDE_EFFORT as the global fallback.
  CLAUDE_EFFORT: effortVar,
  CLAUDE_EFFORT_PLANNING: effortVar,
  CLAUDE_EFFORT_ANALYZER: effortVar,
  CLAUDE_EFFORT_CODER_PLAN: effortVar,
  CLAUDE_EFFORT_CODER: effortVar,
  CLAUDE_EFFORT_REVIEWER: effortVar,
  CLAUDE_EFFORT_TEST_AUTHOR_PLAN: effortVar,
  CLAUDE_EFFORT_TEST_AUTHOR: effortVar,
  CLAUDE_EFFORT_TEST_FIXER: effortVar,
  CLAUDE_EFFORT_FIX_FINDINGS: effortVar,
  CLAUDE_EFFORT_REBASE_RESOLVER: effortVar,
  CLAUDE_EFFORT_FIX_COMMENTS: effortVar,
  CLAUDE_EFFORT_PR_MESSAGE: effortVar,
  // Replay a WI on fixed code: the worktree branches from this ref instead of
  // origin/main. Used by the experiment harness; unset in production.
  WORKTREE_BASE_REF: z.string().optional(),
  PLAN_MAX_TURNS: z.coerce.number().int().positive().default(30),
  STAGE_TIMEOUT_MS_PLAN: z.coerce.number().int().positive().default(600_000),
  STATE_DIR: z.string().default('.state'),
  LOG_DIR: z.string().default('logs'),
  ASSIGNED_TO_FILTER: z.string().optional(),
  SKILLS_SOURCE_DIR: z.string().optional(),
  // Orchestrator-owned file tree(s) copied into every worktree (e.g. the
  // Banking .cli-ruleset.json the team builds with). Comma-separated; applied
  // in order, so a later dir overrides a file from an earlier one.
  WORKTREE_OVERLAY_DIR: z.string().optional(),
  REFERENCE_SOURCE_DIRS: z.string().optional(),
  // Worktree-relative ruleset passed to every `continia deploy` as --ruleset.
  CONTINIA_RULESET: z.string().optional(),
  // `continia deploy --sync-mode`. Unset → the CLI default (Synchronize), which
  // is what production wants: a schema-breaking change should fail, not be
  // forced through. The experiment harness sets ForceSync so an old base can
  // publish over the newer build the dependency install brought along.
  // `continia deploy --unpublish-dependents`. On by default: without it a
  // change to a signature the installed test app calls makes BC recompile that
  // test app during the base app's publish, which fails and rolls the publish
  // back — WI 82605 lost two ~$30 runs to it at the final gate.
  CONTINIA_UNPUBLISH_DEPENDENTS: boolFlag(true),
  // One fresh six-axis review of the final diff before the draft PR. On WI
  // 82605 a replay referee found three blocking/critical bugs the in-loop
  // reviewer had approved; small WIs never showed anything above minor, so it
  // runs only above a diff size.
  FINAL_REVIEW: boolFlag(true),
  FINAL_REVIEW_MIN_LINES: z.coerce.number().int().nonnegative().default(300),
  STAGE_TIMEOUT_MS_FINAL_REVIEW: z.coerce.number().int().positive().optional(),
  // Compile these apps from the untouched base commit before the coder runs.
  // WI 85004 spent $1.66 because a test file on main failed the analyzers: the
  // fixer rewrote it, that pulled its tests into the gate, and they went red.
  // Dependencies (permission-sets, approval) are added by the deploy order.
  BASE_CHECK: boolFlag(true),
  BASE_CHECK_APP_PATHS: z
    .string()
    .default('import,export,import-test,export-test,psp,base-application,base-application-test'),
  // Environment boot + deps installs + one deploy per app, with no LLM call.
  STAGE_TIMEOUT_MS_BASE_CHECK: z.coerce.number().int().positive().default(1_800_000),
  // Delete a WI's environment once its PR is completed or abandoned. The
  // account has a 50-environment quota and DemoPortal's expiry is ~14 days.
  DELETE_ENV_ON_PR_CLOSE: boolFlag(true),
  CONTINIA_SYNC_MODE: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()))
    .pipe(z.enum(['Synchronize', 'ForceSync', 'Recreate']).optional()),
  CLAUDE_CODE_EXECUTABLE_PATH: z.string().optional(),
  COST_LOG_PATH: z.string().optional(),
  // Commit identity for apply-suggestions. mutant-fixer lists the email in its
  // BOT_IDENTITIES so it skips the commits this command pushes.
  BOT_GIT_NAME: z.string().optional(),
  BOT_GIT_EMAIL: z.string().optional(),
});

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const messages = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid configuration:\n${messages}`);
  }
  const p = result.data;

  const continiaAuthMethod =
    p.CONTINIA_AUTH_METHOD ?? (p.CONTINIA_API_TOKEN.trim() !== '' ? 'api-token' : 'azure-ad');

  // A harness smoke test should not need a DemoPortal token — the Continia
  // config is only required when the verification gate actually runs.
  // CONTINIA_ENV_PROFILE_ID is deliberately NOT here: the profile is derived
  // from the worktree's app.json versions, and the pin is only an override.
  // azure-ad needs no token: the CLI reads its saved sign-in instead.
  if (!p.SKIP_BUILD_TEST && continiaAuthMethod === 'api-token') {
    const missing = ([['CONTINIA_API_TOKEN', p.CONTINIA_API_TOKEN]] as const).filter(
      ([, v]) => v.trim() === '',
    );
    if (missing.length > 0) {
      throw new Error(
        `Invalid configuration:\n${missing
          .map(([k]) => `  - ${k}: required unless SKIP_BUILD_TEST=true or CONTINIA_AUTH_METHOD=azure-ad (the verification gate uses the Continia CLI)`)
          .join('\n')}`,
      );
    }
  }

  const assignedToFilter = p.ASSIGNED_TO_FILTER
    ? p.ASSIGNED_TO_FILTER.split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : [];

  const splitPaths = (raw: string): string[] =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  // Both optional: build-and-test derives the deploy set per work item from the
  // changed files plus the selected tests, and scans every app for test
  // codeunits when no scan scope is pinned. Non-empty values override either.
  const continiaAppPaths = splitPaths(p.CONTINIA_APP_PATHS);
  const continiaTestAppPaths = splitPaths(p.CONTINIA_TEST_APP_PATHS ?? '');

  // A blank env var reads as "not set" so an operator can comment a model out
  // by emptying it without the empty string reaching the SDK as a model name.
  const model = (raw: string | undefined): string | undefined => {
    const trimmed = raw?.trim();
    return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
  };
  const planningModel = model(p.CLAUDE_MODEL_PLANNING);
  const coderPlanModel = model(p.CLAUDE_MODEL_CODER_PLAN) ?? planningModel;
  const testPlanModel = model(p.CLAUDE_MODEL_TEST_AUTHOR_PLAN) ?? planningModel;
  const stepModel: Record<string, string> = {};
  const setStep = (step: string, value: string | undefined): void => {
    if (value !== undefined) stepModel[step] = value;
  };
  setStep('analyzer', model(p.CLAUDE_MODEL_ANALYZER));
  setStep('coder-plan', coderPlanModel);
  setStep('coder', model(p.CLAUDE_MODEL_CODER));
  setStep('fix-findings', model(p.CLAUDE_MODEL_FIX_FINDINGS));
  setStep('rebase-resolver', model(p.CLAUDE_MODEL_REBASE_RESOLVER));
  setStep('fix-comments', model(p.CLAUDE_MODEL_FIX_COMMENTS));
  setStep('reviewer', model(p.CLAUDE_MODEL_REVIEWER));
  setStep('test-author-plan', testPlanModel);
  setStep('test-author', model(p.CLAUDE_MODEL_TEST_AUTHOR));
  setStep('test-fixer', model(p.CLAUDE_MODEL_TEST_FIXER));
  setStep('pr-message', model(p.CLAUDE_MODEL_PR_MESSAGE));

  // `p` is typed off the spread `axisVars` too loosely to index by template
  // string, so the axis vars are read through this view.
  const raw = p as unknown as Record<string, string | undefined>;
  for (const [axis, suffix] of Object.entries(REVIEWER_AXIS_ENV_SUFFIX)) {
    setStep(`reviewer:${axis}`, model(raw[`CLAUDE_MODEL_REVIEWER_${suffix}`]));
  }

  // Same shape as stepModel. Effort has a global fallback (CLAUDE_EFFORT) that
  // effortFor applies, so only explicit per-step values land here.
  const planningEffort = p.CLAUDE_EFFORT_PLANNING;
  const stepEffort: Record<string, EffortLevel> = {};
  const setEffort = (step: string, value: EffortLevel | undefined): void => {
    if (value !== undefined) stepEffort[step] = value;
  };
  setEffort('analyzer', p.CLAUDE_EFFORT_ANALYZER);
  setEffort('coder-plan', p.CLAUDE_EFFORT_CODER_PLAN ?? planningEffort);
  setEffort('coder', p.CLAUDE_EFFORT_CODER);
  setEffort('fix-findings', p.CLAUDE_EFFORT_FIX_FINDINGS);
  setEffort('rebase-resolver', p.CLAUDE_EFFORT_REBASE_RESOLVER);
  setEffort('fix-comments', p.CLAUDE_EFFORT_FIX_COMMENTS);
  setEffort('reviewer', p.CLAUDE_EFFORT_REVIEWER);
  setEffort('test-author-plan', p.CLAUDE_EFFORT_TEST_AUTHOR_PLAN ?? planningEffort);
  setEffort('test-author', p.CLAUDE_EFFORT_TEST_AUTHOR);
  setEffort('test-fixer', p.CLAUDE_EFFORT_TEST_FIXER);
  setEffort('pr-message', p.CLAUDE_EFFORT_PR_MESSAGE);
  for (const [axis, suffix] of Object.entries(REVIEWER_AXIS_ENV_SUFFIX)) {
    setEffort(`reviewer:${axis}`, raw[`CLAUDE_EFFORT_REVIEWER_${suffix}`] as EffortLevel | undefined);
  }

  // A configured plan step adds one read-only call to the stage it fronts, so
  // the stage's wall-clock budget has to grow with it or the split would start
  // timing out runs that used to fit.
  const coderPlanBudget = coderPlanModel !== undefined ? p.STAGE_TIMEOUT_MS_PLAN : 0;
  const testPlanBudget = testPlanModel !== undefined ? p.STAGE_TIMEOUT_MS_PLAN : 0;

  // Rounds 2+ run fix-findings instead of the coder, never both, so one round's
  // producer budget is whichever of the two is larger.
  const fixFindingsBudget = p.STAGE_TIMEOUT_MS_FIX_FINDINGS ?? p.STAGE_TIMEOUT_MS_CODER;
  const producerBudget = Math.max(p.STAGE_TIMEOUT_MS_CODER, fixFindingsBudget);
  // Each round now ends with a deploy+test pass and up to MAX_INLOOP_FIX_ATTEMPTS
  // test-fixer calls. SKIP_BUILD_TEST removes the in-loop gate entirely, so the
  // budget must not reserve time for a stage that will not run.
  const inLoopVerifyBudget = p.SKIP_BUILD_TEST
    ? 0
    : (p.MAX_INLOOP_FIX_ATTEMPTS + 1) * p.STAGE_TIMEOUT_MS_VERIFY_PASS +
      p.MAX_INLOOP_FIX_ATTEMPTS * p.STAGE_TIMEOUT_MS_CODER;

  return {
    orgUrl: `https://dev.azure.com/${p.AZURE_DEVOPS_ORG}`,
    project: p.AZURE_DEVOPS_PROJECT,
    pat: p.AZURE_DEVOPS_PAT,
    repositoryName: p.ADO_REPOSITORY_NAME,
    targetRepoPath: p.TARGET_REPO_PATH,
    worktreeBase: p.WORKTREE_BASE,
    triggerTag: p.TRIGGER_TAG,
    blockedTag: p.BLOCKED_TAG,
    needInputTag: p.NEED_INPUT_TAG,
    pollIntervalMinutes: p.POLL_INTERVAL_MINUTES,
    concurrency: p.CONCURRENCY,
    maxRevisions: p.MAX_REVISIONS,
    maxRejectCycles: p.MAX_REJECT_CYCLES,
    coderMaxTurns: p.CODER_MAX_TURNS,
    fixFindingsMaxTurns: p.FIX_FINDINGS_MAX_TURNS ?? p.CODER_MAX_TURNS,
    fixCommentsMaxTurns: p.FIX_COMMENTS_MAX_TURNS ?? p.CODER_MAX_TURNS,
    reviewerMaxTurns: p.REVIEWER_MAX_TURNS,
    testAuthorMaxTurns: p.TEST_AUTHOR_MAX_TURNS,
    maxCostUsdPerWi: p.MAX_COST_USD_PER_WI,
    stageTimeoutMs: {
      'analyzer': p.STAGE_TIMEOUT_MS_ANALYZER,
      'worktree-setup': p.STAGE_TIMEOUT_MS_WORKTREE_SETUP,
      // 'coder' and 'reviewer' run nested inside the top-level 'revision-loop'
      // stage, which is the unit the orchestrator actually times. Their env
      // vars act as per-iteration budgets that size the loop's default.
      'revision-loop':
        p.STAGE_TIMEOUT_MS_REVISION_LOOP ??
        p.MAX_REVISIONS *
          (coderPlanBudget + producerBudget + inLoopVerifyBudget + p.STAGE_TIMEOUT_MS_REVIEWER),
      // Nested inside 'revision-loop', which is what the orchestrator times.
      // Recorded so an operator can read the per-round budget back.
      'fix-findings': fixFindingsBudget,
      'env-provision': p.STAGE_TIMEOUT_MS_ENV_PROVISION,
      'base-check': p.STAGE_TIMEOUT_MS_BASE_CHECK,
      // The build-and-test stage runs up to (fixAttempts+1) deterministic
      // deploy+test passes (VERIFY_PASS budget each) interleaved with up to
      // fixAttempts coder fix calls (CODER budget each).
      'build-and-test':
        p.STAGE_TIMEOUT_MS_BUILD_AND_TEST ??
        (p.MAX_TEST_FIX_ATTEMPTS + 1) * p.STAGE_TIMEOUT_MS_VERIFY_PASS +
          p.MAX_TEST_FIX_ATTEMPTS * p.STAGE_TIMEOUT_MS_CODER,
      'test-author': p.STAGE_TIMEOUT_MS_TEST_AUTHOR + testPlanBudget,
      // One review, at most one fix call, and up to two gate runs (the re-check
      // after the fix, and the restore after a revert).
      'final-review':
        p.STAGE_TIMEOUT_MS_FINAL_REVIEW ??
        p.STAGE_TIMEOUT_MS_REVIEWER +
          fixFindingsBudget +
          (p.SKIP_BUILD_TEST
            ? 0
            : 2 *
              (p.STAGE_TIMEOUT_MS_BUILD_AND_TEST ??
                (p.MAX_TEST_FIX_ATTEMPTS + 1) * p.STAGE_TIMEOUT_MS_VERIFY_PASS +
                  p.MAX_TEST_FIX_ATTEMPTS * p.STAGE_TIMEOUT_MS_CODER)),
      'draft-pr-creator': p.STAGE_TIMEOUT_MS_DRAFT_PR_CREATOR,
      'worktree-teardown': p.STAGE_TIMEOUT_MS_WORKTREE_TEARDOWN,
    },
    claudeModel: p.CLAUDE_MODEL,
    stepModel,
    ...(p.CLAUDE_EFFORT !== undefined ? { claudeEffort: p.CLAUDE_EFFORT } : {}),
    stepEffort,
    ...(model(p.WORKTREE_BASE_REF) !== undefined
      ? { worktreeBaseRef: model(p.WORKTREE_BASE_REF) }
      : {}),
    planMaxTurns: p.PLAN_MAX_TURNS,
    stateDir: p.STATE_DIR,
    logDir: p.LOG_DIR,
    costLogPath: p.COST_LOG_PATH ?? `${p.STATE_DIR}/cost-ledger.jsonl`,
    assignedToFilter,
    continiaCliPath: p.CONTINIA_CLI_PATH,
    continiaEnvProfileId: p.CONTINIA_ENV_PROFILE_ID,
    // Trimmed, and empty falls back to the default: CONTINIA_ENV_LOCALIZATION=
    // (present but blank) bypasses Zod's .default() and would otherwise reach
    // env-provision as "no enabled '' profile".
    continiaEnvLocalization: p.CONTINIA_ENV_LOCALIZATION.trim() || 'base',
    continiaApiToken: p.CONTINIA_API_TOKEN,
    continiaAuthMethod,
    controlPort: p.CONTROL_PORT,
    continiaAppPaths,
    continiaTestAppPaths,
    maxTestFixAttempts: p.MAX_TEST_FIX_ATTEMPTS,
    maxInLoopFixAttempts: p.MAX_INLOOP_FIX_ATTEMPTS,
    continiaTestTimeoutS: p.CONTINIA_TEST_TIMEOUT_S,
    skillsSourceDir: p.SKILLS_SOURCE_DIR,
    ...(splitPaths(p.REFERENCE_SOURCE_DIRS ?? '').length > 0
      ? { referenceSourceDirs: splitPaths(p.REFERENCE_SOURCE_DIRS ?? '') }
      : {}),
    ...(splitPaths(p.WORKTREE_OVERLAY_DIR ?? '').length > 0
      ? { worktreeOverlayDirs: splitPaths(p.WORKTREE_OVERLAY_DIR ?? '') }
      : {}),
    ...(model(p.CONTINIA_RULESET) !== undefined ? { continiaRuleset: model(p.CONTINIA_RULESET) } : {}),
    ...(p.CONTINIA_SYNC_MODE !== undefined ? { continiaSyncMode: p.CONTINIA_SYNC_MODE } : {}),
    continiaUnpublishDependents: p.CONTINIA_UNPUBLISH_DEPENDENTS,
    ...(p.FINAL_REVIEW ? { finalReviewMinLines: p.FINAL_REVIEW_MIN_LINES } : {}),
    deleteEnvOnPrClose: p.DELETE_ENV_ON_PR_CLOSE,
    claudeCodeExecutablePath: p.CLAUDE_CODE_EXECUTABLE_PATH,
    ...(model(p.BOT_GIT_NAME) !== undefined ? { botGitName: model(p.BOT_GIT_NAME) } : {}),
    ...(model(p.BOT_GIT_EMAIL) !== undefined ? { botGitEmail: model(p.BOT_GIT_EMAIL) } : {}),
    skipBuildTest: p.SKIP_BUILD_TEST,
    ...(p.BASE_CHECK && splitPaths(p.BASE_CHECK_APP_PATHS).length > 0
      ? { baseCheckAppPaths: splitPaths(p.BASE_CHECK_APP_PATHS) }
      : {}),
    testSelection: p.TEST_SELECTION,
    maxTestCodeunits: p.CONTINIA_MAX_TEST_CODEUNITS,
    dryRun: false,
  };
}
