import { describe, it, expect, mock } from 'bun:test';
import { buildPipeline, type PipelineBuilderDeps } from '../../src/services/pipeline-builder.ts';
import { buildSuggestionPipeline } from '../../src/services/pipeline-builder.ts';
import {
  buildPrFixFinishStages,
  buildPrFixPipeline,
  buildPrFixRoundStages,
  type PrFixPipelineDeps,
} from '../../src/services/pipeline-builder.ts';
import { loadPrFixConfig, type PrFixConfig } from '../../src/prfix/config.ts';
import { VerificationFailedError } from '../../src/types/index.ts';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { MIN_ENV, makeTestConfig } from '../helpers/app-config.ts';
import { REVIEW_AXES } from '../../src/pipeline/stages/reviewer.ts';
import { createLogger } from '../../src/utils/logger.ts';
import type { AdoClient } from '../../src/sdk/azure-devops-client.ts';
import type {
  AppConfig,
  PipelineState,
  WorktreeContext,
} from '../../src/types/index.ts';
import type {
  AgentRunArgs,
  AgentRunner,
  AgentRunResult,
} from '../../src/pipeline/agent-stage.ts';
import type { WorktreeManager } from '../../src/services/worktree-manager.ts';
import type { ContiniaCli } from '../../src/services/continia-cli.ts';
import { TEST_USAGE } from '../helpers/agent-usage.ts';

const config: AppConfig = {
  orgUrl: 'https://x',
  project: 'p',
  pat: 'pat',
  repositoryName: 'test-repo',
  targetRepoPath: '/r',
  worktreeBase: '/w',
  triggerTag: 'agent implement',
  blockedTag: 'agent-blocked',
  needInputTag: 'need-input',
  pollIntervalMinutes: 5,
  concurrency: 1,
  maxRevisions: 3,
  maxRejectCycles: 3,
  coderMaxTurns: 80, reviewerMaxTurns: 50,
  testAuthorMaxTurns: 50,
  maxCostUsdPerWi: 5.00,
  stageTimeoutMs: {},
  claudeModel: 'claude-opus-4-7',
  stateDir: '.state', logDir: 'logs',
  assignedToFilter: [],
  continiaCliPath: '.tools/continia.exe', continiaEnvProfileId: 'prof-1', continiaEnvLocalization: 'base', continiaApiToken: 'tok', continiaAuthMethod: 'api-token', continiaAppPaths: ['App'], continiaTestAppPaths: ['App'], maxTestFixAttempts: 2, continiaTestTimeoutS: 600, dryRun: false, skipBuildTest: false, testSelection: 'all', maxTestCodeunits: 0, costLogPath: '.state/cost-ledger.jsonl',
};

const sampleWorktree: WorktreeContext = {
  path: '/w/wi-101-fix-login',
  branch: 'agent/wi-101-fix-login',
  baseSha: 'abc123',
};

function makeAdo(): AdoClient {
  return {
    queryWorkItemsByTag: async () => [],
    getWorkItem: async () => ({
      id: 101,
      fields: { 'System.Title': 'WI', 'System.State': 'Active' },
    }),
    getWorkItemComments: async () => [],
    getWorkItemUpdates: async () => [],
    createPullRequestThread: async () => {},
    listPullRequestThreads: async () => [],
    replyToPullRequestThread: async () => {},
    getPullRequestStatus: async () => 'active' as const,
    getPullRequest: async () => ({ id: 0 }) as never,
    listActivePullRequests: async () => [],
    addTagToWorkItem: async () => {},
    removeTagFromWorkItem: async () => {},
    addWorkItemComment: async () => {},
    createPullRequest: async () => ({ id: 0, url: '', sourceRefName: '', targetRefName: '' }),
  };
}

function makeWorktreeManager(): WorktreeManager {
  return {
    ensureWorktree: async () => sampleWorktree,
    removeWorktree: mock(async () => {}),
  };
}

/** Fully green fake ContiniaCli: env provisions, deploys compile, tests pass. */
function makeGreenContiniaCli(): ContiniaCli {
  return {
    createEnvironment: mock(async () => ({ id: 'env-9', status: 'Draft', url: 'https://bc/env-9' })),
    startEnvironment: mock(async () => {}),
    getEnvironment: mock(async () => ({ id: 'env-9', status: 'Running', url: 'https://bc/env-9' })),
    waitForRunning: mock(async () => ({ id: 'env-9', status: 'Running', url: 'https://bc/env-9' })),
    installDependencies: mock(async () => ({ skippedCount: 0, symbolsMissingCount: 0 })),
    previewDependencies: mock(async (): Promise<string[]> => []),
    installAppById: mock(async () => {}),
    downloadSymbols: mock(async () => {}),
    deployApp: mock(async () => [{ app: 'App', compiled: true, published: true }]),
    runTests: mock(async () => ({
      status: 'completed', passed: true,
      summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      tests: [{ name: 'T', result: 'Pass' }],
    })),
  } as unknown as ContiniaCli;
}

const greenCodeunits = async () => [{ id: 148001, name: 'Tests', file: 'x.al' }];

function makeState(): PipelineState {
  return {
    workItemId: 101,
    slug: 'fix-login',
    startedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    currentStage: 'analyzer',
    history: [],
    outputs: {},
  };
}

function makeCtx() {
  return {
    config,
    logger: createLogger(),
    abortFlag: { aborted: false },
    signal: new AbortController().signal,
    now: () => new Date(),
  };
}

interface RecordingRunner extends AgentRunner {
  calls: AgentRunArgs<unknown>[];
}

function makeRecordingRunner(
  responder: (args: AgentRunArgs<unknown>) => unknown,
): RecordingRunner {
  const calls: AgentRunArgs<unknown>[] = [];
  return {
    calls,
    async run<T>(args: AgentRunArgs<T>): Promise<AgentRunResult<T>> {
      calls.push(args as AgentRunArgs<unknown>);
      return { value: responder(args as AgentRunArgs<unknown>) as unknown as T, costUsd: 0, toolUsage: {}, usage: TEST_USAGE };
    },
  };
}

describe('buildPipeline (Plan 5 full chain, legacy tests)', () => {
  it('returns the 9-stage pipeline in order: analyzer → worktree-setup → env-provision → revision-loop → test-author → build-and-test → final-review → draft-pr-creator → worktree-teardown', () => {
    const stages = buildPipeline({
      config,
      logger: createLogger(),
      ado: makeAdo(),
      runner: makeRecordingRunner(() => ({})),
      worktreeManager: makeWorktreeManager(),
      continiaCli: makeGreenContiniaCli(),
      discoveredSkills: [],
      analyzerPromptTemplate: 'A',
      coderPromptTemplate: 'C',
      testAuthorPromptTemplate: 'T',
      testFixerPromptTemplate: 'F',
      prDescriptionTemplate: 'D',
      prMessagePromptTemplate: 'P',
      pushBranch: mock(async () => {}),
    });
    expect(stages).toHaveLength(9);
    expect(stages.map((s) => s.name)).toEqual([
      'analyzer',
      'worktree-setup',
      'env-provision',
      'revision-loop',
      'test-author',
      'build-and-test',
      'final-review',
      'draft-pr-creator',
      'worktree-teardown',
    ]);
  });

  it('end-to-end happy path: analyzer proceeds → coder commits → reviewer approves → test-author commits → draft-pr-creator → worktree-teardown', async () => {
    const runner = makeRecordingRunner((args) => {
      const sysPrompt = args.systemPromptAppend ?? '';
      if (sysPrompt === 'A') {
        return { verdict: 'proceed', summary: 'ready', reasons: [] };
      }
      if (sysPrompt === 'C') {
        return { summary: 'coded', filesChanged: ['x.ts'], commits: ['abc'] };
      }
      if (sysPrompt === 'T') {
        return {
          summary: 'tested',
          testFilesChanged: ['x.test.ts'],
          commits: ['def'],
        };
      }
      if (sysPrompt.startsWith('R\n\n')) {
        return { findings: [] };
      }
      return {};
    });
    const worktreeManager = makeWorktreeManager();
    const ado = makeAdo();
    const pushBranch = mock(async () => {});
    const continiaCli = makeGreenContiniaCli();
    const stages = buildPipeline({
      config,
      logger: createLogger(),
      ado,
      runner,
      worktreeManager,
      continiaCli,
      discoveredSkills: [],
      analyzerPromptTemplate: 'A',
      coderPromptTemplate: 'C',
      testAuthorPromptTemplate: 'T',
      testFixerPromptTemplate: 'F',
      reviewerSharedPromptTemplate: 'R',
      reviewerAxisPromptTemplates: Object.fromEntries(
        REVIEW_AXES.map((a) => [a, a]),
      ) as Record<typeof REVIEW_AXES[number], string>,
      prDescriptionTemplate: 'D',
      prMessagePromptTemplate: 'P',
      pushBranch,
      getCurrentHeadSha: async () => 'deadbeef',
      resetWorktree: async () => {},
      discoverTestCodeunits: greenCodeunits,
    });
    let state = makeState();
    const ctx = makeCtx();
    for (const stage of stages) {
      state = await stage.execute(state, ctx);
    }
    // 10 = analyzer + coder + 6 reviewer axes + test-author + pr-message (no fix calls on green)
    expect(runner.calls).toHaveLength(10);
    expect(state.outputs.analyzer).toBeDefined();
    expect(state.outputs.worktree).toEqual(sampleWorktree);
    expect(state.outputs.environment).toMatchObject({ envId: 'env-9' });
    expect(state.outputs.verification).toMatchObject({ passed: true, attempts: 0 });
    expect(state.outputs.coder).toEqual({
      summary: 'coded',
      filesChanged: ['x.ts'],
      commits: ['abc'],
    });
    expect(state.outputs.reviewer).toEqual({
      approved: true,
      findings: [],
      attempts: 1,
      byAxis: Object.fromEntries(REVIEW_AXES.map((a) => [a, []])),
    });
    expect(state.outputs.testAuthor).toEqual({
      summary: 'tested',
      testFilesChanged: ['x.test.ts'],
      commits: ['def'],
    });
    expect(state.outputs.draftPr).toMatchObject({ id: 0, url: '', branch: sampleWorktree.branch });
    expect(pushBranch).toHaveBeenCalledTimes(1);
    expect(worktreeManager.removeWorktree as ReturnType<typeof mock>).toHaveBeenCalledTimes(1);
  });

  it('revisionLoop runs exactly one iteration (coder + 6 reviewer axes)', async () => {
    const runner = makeRecordingRunner((args) => {
      const sysPrompt = args.systemPromptAppend ?? '';
      if (sysPrompt.startsWith('R\n\n')) {
        return { findings: [] };
      }
      // coder call
      return { summary: 's', filesChanged: [], commits: [] };
    });
    const stages = buildPipeline({
      config,
      logger: createLogger(),
      ado: makeAdo(),
      runner,
      worktreeManager: makeWorktreeManager(),
      continiaCli: makeGreenContiniaCli(),
      discoveredSkills: [],
      analyzerPromptTemplate: 'A',
      coderPromptTemplate: 'C',
      testAuthorPromptTemplate: 'T',
      testFixerPromptTemplate: 'F',
      reviewerSharedPromptTemplate: 'R',
      reviewerAxisPromptTemplates: Object.fromEntries(
        REVIEW_AXES.map((a) => [a, a]),
      ) as Record<typeof REVIEW_AXES[number], string>,
      prDescriptionTemplate: 'D',
      prMessagePromptTemplate: 'P',
      pushBranch: mock(async () => {}),
      getCurrentHeadSha: async () => 'deadbeef',
      resetWorktree: async () => {},
      discoverTestCodeunits: greenCodeunits,
    });
    const revisionLoopStage = stages[3]!;
    expect(revisionLoopStage.name).toBe('revision-loop');
    const state = makeState();
    state.outputs.analyzer = { verdict: 'proceed', summary: 's', reasons: [] };
    state.outputs.wiContext = {
      id: 101,
      title: 't',
      workItemType: '',
      state: '',
      description: '',
      reproSteps: '',
      acceptanceCriteria: '',
      images: [],
      comments: [],
    };
    state.outputs.worktree = sampleWorktree;
    const result = await revisionLoopStage.execute(state, makeCtx());
    expect(result.outputs.reviewer).toEqual({
      approved: true,
      findings: [],
      attempts: 1,
      byAxis: Object.fromEntries(REVIEW_AXES.map((a) => [a, []])),
    });
    // 7 = coder + 6 reviewer axes
    expect(runner.calls).toHaveLength(7);
  });
});

describe('buildPipeline (Plan 5 full chain)', () => {
  it('onExhausted throws when reviewer rejects maxRevisions times', async () => {
    const localConfig: AppConfig = { ...config, maxRevisions: 2 };
    const runner = makeRecordingRunner((args) => {
      const sys = args.systemPromptAppend ?? '';
      if (sys === 'C') {
        return { summary: 'coded', filesChanged: [], commits: [] };
      }
      if (sys.startsWith('R\n\n')) {
        // reviewer always blocks
        return { findings: [{ severity: 'blocking', title: 'Bad', file: 'x.ts' }] };
      }
      return {};
    });
    const stages = buildPipeline({
      config: localConfig,
      logger: createLogger(),
      ado: makeAdo(),
      runner,
      worktreeManager: makeWorktreeManager(),
      continiaCli: makeGreenContiniaCli(),
      discoveredSkills: [],
      analyzerPromptTemplate: 'A',
      coderPromptTemplate: 'C',
      // Round 2 (maxRevisions: 2 with a reviewer that always blocks) runs
      // fix-findings, not the coder — reuse the same 'C' dispatch so the
      // recording runner's coded response also covers it.
      fixFindingsPromptTemplate: 'C',
      testAuthorPromptTemplate: 'T',
      testFixerPromptTemplate: 'F',
      reviewerSharedPromptTemplate: 'R',
      reviewerAxisPromptTemplates: Object.fromEntries(
        REVIEW_AXES.map((a) => [a, a]),
      ) as Record<typeof REVIEW_AXES[number], string>,
      prDescriptionTemplate: 'D',
      prMessagePromptTemplate: 'P',
      pushBranch: mock(async () => {}),
      getCurrentHeadSha: async () => 'deadbeef',
      resetWorktree: async () => {},
      discoverTestCodeunits: greenCodeunits,
    });
    const revisionLoopStage = stages[3]!;
    expect(revisionLoopStage.name).toBe('revision-loop');

    const state = makeState();
    state.outputs.analyzer = { verdict: 'proceed', summary: 's', reasons: [] };
    state.outputs.wiContext = {
      id: 101,
      title: 't',
      workItemType: '',
      state: '',
      description: '',
      reproSteps: '',
      acceptanceCriteria: '',
      images: [],
      comments: [],
    };
    state.outputs.worktree = sampleWorktree;

    await expect(revisionLoopStage.execute(state, makeCtx())).rejects.toThrow(/exhausted/i);
  });

  it('injects prDescriptionTemplate override into the draft-PR creator stage', async () => {
    const capturedDescriptions: string[] = [];
    const ado: AdoClient = {
      ...makeAdo(),
      createPullRequest: mock(async (args) => {
        capturedDescriptions.push(args.description);
        return { id: 42, url: 'https://example.com/pr/42', sourceRefName: '', targetRefName: '' };
      }),
    };
    const pushBranch = mock(async () => {});

    const runner = makeRecordingRunner((args) => {
      const sys = args.systemPromptAppend ?? '';
      if (sys === 'A') return { verdict: 'proceed', summary: 'ready', reasons: [] };
      if (sys === 'C') return { summary: 'coded', filesChanged: ['x.ts'], commits: ['abc'] };
      if (sys === 'T') return { summary: 'tested', testFilesChanged: ['x.test.ts'], commits: ['def'] };
      if (sys.startsWith('R\n\n')) return { findings: [] };
      return {};
    });

    const stages = buildPipeline({
      config,
      logger: createLogger(),
      ado,
      runner,
      worktreeManager: makeWorktreeManager(),
      continiaCli: makeGreenContiniaCli(),
      discoveredSkills: [],
      analyzerPromptTemplate: 'A',
      coderPromptTemplate: 'C',
      testAuthorPromptTemplate: 'T',
      testFixerPromptTemplate: 'F',
      reviewerSharedPromptTemplate: 'R',
      reviewerAxisPromptTemplates: Object.fromEntries(
        REVIEW_AXES.map((a) => [a, a]),
      ) as Record<typeof REVIEW_AXES[number], string>,
      prDescriptionTemplate: 'CUSTOM_TEMPLATE {{wi-id}} {{environment-id}}',
      pushBranch,
      getCurrentHeadSha: async () => 'deadbeef',
      resetWorktree: async () => {},
      discoverTestCodeunits: greenCodeunits,
    });

    let state = makeState();
    state.outputs.wiContext = {
      id: 101,
      title: 'Fix Login',
      workItemType: 'Bug',
      state: 'Active',
      description: 'desc',
      reproSteps: '',
      acceptanceCriteria: '',
      images: [],
      comments: [],
    };
    const ctx = makeCtx();
    for (const stage of stages) {
      state = await stage.execute(state, ctx);
    }

    expect(capturedDescriptions).toHaveLength(1);
    expect(capturedDescriptions[0]).toContain('CUSTOM_TEMPLATE');
    expect(capturedDescriptions[0]).toContain('101');
    expect(capturedDescriptions[0]).toContain('env-9');
    expect(state.outputs.draftPr).toMatchObject({ id: 42, url: 'https://example.com/pr/42' });
  });
});

describe('buildPipeline (Task 11 — SKIP_BUILD_TEST smoke bypass)', () => {
  it('omits env-provision and build-and-test when skipBuildTest is set', () => {
    const stages = buildPipeline({
      config: { ...config, skipBuildTest: true },
      logger: createLogger(),
      ado: makeAdo(),
      runner: makeRecordingRunner(() => ({})),
      worktreeManager: makeWorktreeManager(),
      continiaCli: makeGreenContiniaCli(),
      discoveredSkills: [],
      analyzerPromptTemplate: 'A',
      coderPromptTemplate: 'C',
      testAuthorPromptTemplate: 'T',
      testFixerPromptTemplate: 'F',
      prDescriptionTemplate: 'D',
      prMessagePromptTemplate: 'P',
      pushBranch: mock(async () => {}),
    });
    expect(stages.map((s) => s.name)).toEqual([
      'analyzer',
      'worktree-setup',
      'revision-loop',
      'test-author',
      'final-review',
      'draft-pr-creator',
      'worktree-teardown',
    ]);
  });
});

describe('buildPipeline (Task 8 — wire fix-findings + verify into revision-loop)', () => {
  const deps: PipelineBuilderDeps = {
    config,
    logger: createLogger(),
    ado: makeAdo(),
    runner: makeRecordingRunner(() => ({})),
    worktreeManager: makeWorktreeManager(),
    continiaCli: makeGreenContiniaCli(),
    discoveredSkills: [],
    analyzerPromptTemplate: 'A',
    coderPromptTemplate: 'C',
    fixFindingsPromptTemplate: 'C',
    testAuthorPromptTemplate: 'T',
    testFixerPromptTemplate: 'F',
    prDescriptionTemplate: 'D',
    prMessagePromptTemplate: 'P',
    pushBranch: mock(async () => {}),
  };

  it('adds base-check after env-provision when apps are configured, and never under SKIP_BUILD_TEST', () => {
    const withCheck = { ...deps.config, baseCheckAppPaths: ['export'] };
    const names = buildPipeline({ ...deps, config: withCheck }).map((s) => s.name);
    expect(names.slice(0, 5)).toEqual(['analyzer', 'worktree-setup', 'env-provision', 'base-check', 'revision-loop']);

    expect(buildPipeline({ ...deps, config: { ...withCheck, skipBuildTest: true } }).map((s) => s.name)).not.toContain('base-check');
    expect(buildPipeline({ ...deps, config: { ...deps.config, baseCheckAppPaths: [] } }).map((s) => s.name)).not.toContain('base-check');
  });

  it('omits env-provision and build-and-test (top-level) when SKIP_BUILD_TEST is set', () => {
    const stages = buildPipeline({ ...deps, config: { ...deps.config, skipBuildTest: true } });
    expect(stages.map((s) => s.name)).toEqual([
      'analyzer', 'worktree-setup', 'revision-loop', 'test-author',
      'final-review', 'draft-pr-creator', 'worktree-teardown',
    ]);
  });

  // `verify` is nested INSIDE revision-loop, never a top-level stage, so no
  // assertion on `stages.map(s => s.name)` can prove it was omitted — that
  // list is identical whether or not `pipeline-builder.ts` builds the gate at
  // all. Proving the omission requires actually running the loop and
  // observing that the verify gate's ContiniaCli is never touched.
  it('never touches the verify gate\'s ContiniaCli when SKIP_BUILD_TEST is set', async () => {
    const cli = makeGreenContiniaCli();
    const runner = makeRecordingRunner((args) => {
      const sys = args.systemPromptAppend ?? '';
      if (sys.startsWith('R\n\n')) return { findings: [] };
      return { summary: 's', filesChanged: [], commits: [] };
    });
    const stages = buildPipeline({
      ...deps,
      runner,
      continiaCli: cli,
      reviewerSharedPromptTemplate: 'R',
      reviewerAxisPromptTemplates: Object.fromEntries(
        REVIEW_AXES.map((a) => [a, a]),
      ) as Record<typeof REVIEW_AXES[number], string>,
      config: { ...deps.config, skipBuildTest: true },
      getCurrentHeadSha: async () => 'deadbeef',
      resetWorktree: async () => {},
    });
    const revisionLoopStage = stages.find((s) => s.name === 'revision-loop')!;
    expect(revisionLoopStage).toBeDefined();

    const state = makeState();
    state.outputs.analyzer = { verdict: 'proceed', summary: 's', reasons: [] };
    state.outputs.wiContext = {
      id: 101,
      title: 't',
      workItemType: '',
      state: '',
      description: '',
      reproSteps: '',
      acceptanceCriteria: '',
      images: [],
      comments: [],
    };
    state.outputs.worktree = sampleWorktree;

    const result = await revisionLoopStage!.execute(state, makeCtx());

    // Approved on attempt 1 (reviewer returns no findings), so this proves
    // the loop never even attempted a verify round — not merely that a
    // verify round would have been a no-op.
    expect((result.outputs.reviewer as { approved: boolean }).approved).toBe(true);
    expect(result.outputs.verification).toBeUndefined();
    expect((cli.deployApp as unknown as ReturnType<typeof mock>).mock.calls).toHaveLength(0);
    expect((cli.runTests as unknown as ReturnType<typeof mock>).mock.calls).toHaveLength(0);
  });

  it('builds the full chain with env-provision and build-and-test otherwise', () => {
    const stages = buildPipeline({ ...deps, config: { ...deps.config, skipBuildTest: false } });
    expect(stages.map((s) => s.name)).toEqual([
      'analyzer', 'worktree-setup', 'env-provision', 'revision-loop', 'test-author',
      'build-and-test', 'final-review', 'draft-pr-creator', 'worktree-teardown',
    ]);
  });
});

describe('buildSuggestionPipeline', () => {
  const deps = () => ({
    config: makeTestConfig(),
    logger: { info() {}, warn() {}, error() {} },
    ado: {} as never,
    git: {} as never,
    runner: {} as never,
    discoveredSkills: [],
    promptTemplate: 'x',
  });

  it('pr mode: worktree, apply, push, stacked PR', () => {
    expect(buildSuggestionPipeline(deps(), 'pr').map((s) => s.name)).toEqual([
      'suggestion-worktree', 'apply-fixes', 'push-suggestions', 'create-stacked-pr',
    ]);
  });

  it('push mode: no PR stage', () => {
    expect(buildSuggestionPipeline(deps(), 'push').map((s) => s.name)).toEqual([
      'suggestion-worktree', 'apply-fixes', 'push-suggestions',
    ]);
  });
});

describe('buildPrFixPipeline', () => {
  const prfixFor = (env: Record<string, string> = {}): PrFixConfig =>
    loadPrFixConfig({ ...MIN_ENV, BOT_GIT_NAME: 'bot', BOT_GIT_EMAIL: 'bot@x', ...env });
  const deps = (prfix: PrFixConfig, overrides: Partial<PrFixPipelineDeps> = {}): PrFixPipelineDeps => ({
    prfix,
    logger: { info() {}, warn() {}, error() {} },
    ado: {} as never,
    git: {} as never,
    continiaCli: makeGreenContiniaCli(),
    runner: makeRecordingRunner(() => ({})),
    resolverPromptTemplate: 'x',
    testFixerPromptTemplate: 'F',
    discoveredSkills: [],
    ...overrides,
  });

  it('buildPrFixPipeline stage order with and without SKIP_BUILD_TEST', () => {
    expect(buildPrFixPipeline(deps(prfixFor())).map((s) => s.name)).toEqual([
      'pr-intake', 'pr-worktree', 'rebase-onto-target', 'renumber-collisions', 'push-rebased', 'pr-comment',
    ]);
    const verified = prfixFor({ SKIP_BUILD_TEST: 'false', CONTINIA_API_TOKEN: 'tok' });
    expect(buildPrFixPipeline(deps(verified)).map((s) => s.name)).toEqual([
      'pr-intake', 'pr-worktree', 'rebase-onto-target', 'renumber-collisions', 'env-provision', 'build-and-test',
      'push-rebased', 'pr-comment',
    ]);
  });

  it('holdBeforePush omits push-rebased and pr-comment; buildPrFixFinishStages returns them', () => {
    const d = deps(prfixFor({ SKIP_BUILD_TEST: 'false', CONTINIA_API_TOKEN: 'tok' }), { holdBeforePush: true });
    expect(buildPrFixPipeline(d).map((s) => s.name)).toEqual([
      'pr-intake', 'pr-worktree', 'rebase-onto-target', 'renumber-collisions', 'env-provision', 'build-and-test',
    ]);
    expect(buildPrFixFinishStages(d).map((s) => s.name)).toEqual(['push-rebased', 'pr-comment', 'reply-threads']);
  });

  it('buildPrFixPipeline without commentJob is unchanged', () => {
    const verified = prfixFor({ SKIP_BUILD_TEST: 'false', CONTINIA_API_TOKEN: 'tok' });
    const stages = buildPrFixPipeline(deps(verified, { fixCommentsPromptTemplate: 'P' }));
    expect(stages.map((s) => s.name)).toEqual([
      'pr-intake', 'pr-worktree', 'rebase-onto-target', 'renumber-collisions', 'env-provision', 'build-and-test',
      'push-rebased', 'pr-comment',
    ]);
    expect(stages.find((s) => s.name === 'build-and-test')?.costFree).toBeFalsy();
    expect(stages.find((s) => s.name === 'env-provision')?.costFree).toBeFalsy();
  });

  it('with commentJob it inserts fix-comments before env-provision and marks the gate stages costFree', () => {
    const verified = prfixFor({ SKIP_BUILD_TEST: 'false', CONTINIA_API_TOKEN: 'tok' });
    const stages = buildPrFixPipeline(deps(verified, { commentJob: true, holdBeforePush: true, fixCommentsPromptTemplate: 'P' }));
    expect(stages.map((s) => s.name)).toEqual([
      'pr-intake', 'pr-worktree', 'rebase-onto-target', 'renumber-collisions', 'fix-comments', 'env-provision', 'build-and-test',
    ]);
    expect(stages.find((s) => s.name === 'env-provision')?.costFree).toBe(true);
    expect(stages.find((s) => s.name === 'build-and-test')?.costFree).toBe(true);
    expect(stages.find((s) => s.name === 'fix-comments')?.costFree).toBeFalsy();
  });

  it('buildPrFixRoundStages is [fix-comments, env-provision, build-and-test]', () => {
    const verified = prfixFor({ SKIP_BUILD_TEST: 'false', CONTINIA_API_TOKEN: 'tok' });
    const stages = buildPrFixRoundStages(deps(verified, { fixCommentsPromptTemplate: 'P' }));
    expect(stages.map((s) => s.name)).toEqual(['fix-comments', 'env-provision', 'build-and-test']);
    expect(stages.slice(1).every((s) => s.costFree === true)).toBe(true);
  });

  it('buildPrFixFinishStages ends with reply-threads', () => {
    const d = deps(prfixFor());
    expect(buildPrFixFinishStages(d).map((s) => s.name).at(-1)).toBe('reply-threads');
  });

  it('build-and-test gets maxTestFixAttempts 0', async () => {
    const prfix = prfixFor({ SKIP_BUILD_TEST: 'false', CONTINIA_API_TOKEN: 'tok', CONTINIA_APP_PATHS: 'App', TEST_SELECTION: 'all' });
    expect(prfix.app.maxTestFixAttempts).toBe(0);
    // The builder pins it too: a caller-supplied config with a fix budget still gets none.
    prfix.app.maxTestFixAttempts = 2;

    const wtPath = mkdtempSync(join(tmpdir(), 'prfix-bt-'));
    mkdirSync(join(wtPath, 'App'));
    writeFileSync(join(wtPath, 'App', 'app.json'), JSON.stringify({ name: 'App', dependencies: [] }));

    const cli = makeGreenContiniaCli();
    (cli as unknown as { runTests: unknown }).runTests = mock(async () => ({
      status: 'completed', passed: false,
      summary: { total: 1, passed: 0, failed: 1, skipped: 0 },
      tests: [{ name: 'T', result: 'Fail', message: 'boom' }],
    }));
    const runner = makeRecordingRunner(() => ({ summary: 's', filesChanged: [], commits: [] }));
    const stages = buildPrFixPipeline(deps(prfix, { continiaCli: cli, runner, discoverTestCodeunits: greenCodeunits }));
    const bt = stages.find((s) => s.name === 'build-and-test')!;

    const state = makeState();
    state.outputs.worktree = { path: wtPath, branch: 'prfix/pr-42', baseSha: 'abc' };
    state.outputs.environment = { envId: 'env-9', name: 'wi-42-pr-42', status: 'Running', createdAt: 'x' };
    state.outputs.wiContext = {
      id: 42, title: 't', workItemType: 'Pull Request', state: 'active',
      description: '', reproSteps: '', acceptanceCriteria: '', images: [], comments: [],
    };

    const err = await bt.execute(state, { ...makeCtx(), config: prfix.app }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerificationFailedError);
    expect((err as VerificationFailedError).attempts).toBe(0);
    expect(runner.calls).toHaveLength(0);
  });

  it('threads keepEnv into pr-comment: the environment is linked only when kept', async () => {
    const prfix = prfixFor({ SKIP_BUILD_TEST: 'false', CONTINIA_API_TOKEN: 'tok' });
    const pr = {
      id: 42, status: 'active', title: 'T', sourceRefName: 'refs/heads/f', targetRefName: 'refs/heads/main',
      headCommit: 'h', isDraft: false, url: 'u',
    };
    const commentFor = async (keepEnv: boolean | undefined): Promise<string> => {
      const createPullRequestThread = mock(async (_a: { content: string }, _o?: unknown) => {});
      const ado = { createPullRequestThread } as unknown as AdoClient;
      const stages = buildPrFixPipeline(deps(prfix, { ado, ...(keepEnv === undefined ? {} : { keepEnv }) }));
      const state = makeState();
      state.outputs.prFixInput = { pullRequestId: 42, repository: 'test-repo', pr };
      state.outputs.rebase = { preRebaseSha: 'a', targetSha: 'b', newHeadSha: 'c', commitsReplayed: 1, conflicts: [] };
      state.outputs.verification = { attempts: 0, compiled: true, deploy: [], testRuns: [], passed: true };
      state.outputs.environment = { envId: 'e', name: 'wi-42-pr-42', url: 'https://env.example/x', status: 'Running', createdAt: 'x' };
      await stages.find((s) => s.name === 'pr-comment')!.execute(state, { ...makeCtx(), config: prfix.app });
      return createPullRequestThread.mock.calls[0]?.[0].content ?? '';
    };
    expect(await commentFor(undefined)).not.toContain('https://env.example/x');
    expect(await commentFor(true)).toContain('https://env.example/x');
  });
});
