import { describe, it, expect, mock } from 'bun:test';
import {
  createBaseCheckStage,
  createFileBaseCheckCache,
  type BaseCheckCache,
  type BaseCheckDeps,
} from '../../../src/pipeline/stages/base-check.ts';
import { createLogger, type Logger } from '../../../src/utils/logger.ts';
import type { PipelineContext } from '../../../src/pipeline/stage.ts';
import type { ContiniaCli } from '../../../src/services/continia-cli.ts';
import type { WorktreeManager } from '../../../src/services/worktree-manager.ts';
import type { AlApp } from '../../../src/utils/al-app-graph.ts';
import {
  BaseCheckFailedError,
  type AppConfig,
  type BaseCheckOutput,
  type DeployAppResult,
  type EnvironmentOutput,
  type PipelineState,
  type WorktreeContext,
} from '../../../src/types/index.ts';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const worktree: WorktreeContext = {
  path: '/repos/.worktrees/wi-101-fix-login',
  branch: 'agent/wi-101-fix-login',
  baseSha: 'abc123def456',
};

const environment: EnvironmentOutput = {
  envId: 'env-9',
  name: 'wi-101-fix-login',
  status: 'Creating',
  createdAt: '2026-07-07T10:00:00Z',
  bcVersion: '29.0.0.0',
};

const baseConfig: AppConfig = {
  orgUrl: 'https://x', project: 'p', pat: 't',
  repositoryName: 'test-repo',
  targetRepoPath: '/repos/target', worktreeBase: '/repos/.worktrees',
  triggerTag: 'agent implement', blockedTag: 'agent-blocked', needInputTag: 'need-input',
  pollIntervalMinutes: 5, concurrency: 1, maxRevisions: 3, maxRejectCycles: 3,
  coderMaxTurns: 80, reviewerMaxTurns: 50, testAuthorMaxTurns: 50,
  maxCostUsdPerWi: 5.00, stageTimeoutMs: {},
  claudeModel: 'm', stateDir: '.state', logDir: 'logs', assignedToFilter: [],
  continiaCliPath: '.tools/continia.exe',
  continiaEnvProfileId: 'prof-1',
  continiaEnvLocalization: 'base',
  continiaApiToken: 'tok', continiaAuthMethod: 'api-token',
  continiaAppPaths: [],
  continiaTestAppPaths: [],
  maxTestFixAttempts: 2,
  maxInLoopFixAttempts: 1,
  continiaTestTimeoutS: 600,
  dryRun: false,
  skipBuildTest: false, testSelection: 'related', maxTestCodeunits: 0,
  costLogPath: '.state/cost-ledger.jsonl',
  baseCheckAppPaths: ['export', 'export-test'],
};

// export-test → export → base-application → permission-sets
const apps: AlApp[] = [
  { dir: 'base-application', name: 'Continia Banking', dependencies: ['Permission Sets', 'Base Application'] },
  { dir: 'export', name: 'Export', dependencies: ['Continia Banking'] },
  { dir: 'export-test', name: 'Export Test', dependencies: ['Export', 'Library Assert'] },
  { dir: 'permission-sets', name: 'Permission Sets', dependencies: [] },
];
const DEPLOY_ORDER = ['permission-sets', 'base-application', 'export', 'export-test'];

function makeCliMock(overrides: Record<string, unknown> = {}) {
  return {
    waitForRunning: mock(async () => ({ id: 'env-9', status: 'Running', url: 'https://bc/env-9' })),
    installAppById: mock(async () => {}),
    installDependencies: mock(async () => ({ skippedCount: 0, symbolsMissingCount: 0 })),
    previewDependencies: mock(async (): Promise<string[]> => []),
    downloadSymbols: mock(async () => {}),
    deployApp: mock(async (_e: string, app: string): Promise<DeployAppResult[]> => [
      { app, compiled: true, published: true },
    ]),
    runTests: mock(async () => {
      throw new Error('base-check must not run tests');
    }),
    ...overrides,
  };
}

function memoryCache(seed: Array<[string, string]> = []) {
  const entries = new Map<string, string>(seed);
  const cache: BaseCheckCache = {
    has: (sha, fingerprint) => entries.get(sha) === fingerprint,
    put: (sha, fingerprint) => {
      entries.set(sha, fingerprint);
    },
  };
  return { cache, entries };
}

function makeHarness(overrides: Partial<BaseCheckDeps> & { cli?: ReturnType<typeof makeCliMock> } = {}) {
  const warnings: string[] = [];
  const infos: string[] = [];
  const logger: Logger = {
    ...createLogger(),
    info: (m: string) => {
      infos.push(m);
    },
    warn: (m: string) => {
      warnings.push(m);
    },
  };
  const cli = overrides.cli ?? makeCliMock();
  const removeWorktree = mock(async () => {});
  const worktreeManager = {
    ensureWorktree: mock(async () => worktree),
    removeWorktree,
  } as unknown as WorktreeManager;
  const { cache, entries } = memoryCache();
  const stage = createBaseCheckStage({
    config: baseConfig,
    continiaCli: cli as unknown as ContiniaCli,
    worktreeManager,
    logger,
    cache,
    getCurrentHeadSha: async () => worktree.baseSha,
    discoverAlApps: () => apps,
    ...overrides,
  });
  return { stage, cli, warnings, infos, removeWorktree, cacheEntries: entries };
}

function readyState(): PipelineState {
  return {
    workItemId: 101,
    slug: 'fix-login',
    startedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    currentStage: 'base-check',
    history: [],
    outputs: { worktree: { ...worktree }, environment: { ...environment } },
  };
}

function makeCtx(signal: AbortSignal = new AbortController().signal): PipelineContext {
  return {
    config: baseConfig,
    logger: createLogger(),
    abortFlag: { aborted: false },
    signal,
    now: () => new Date('2026-07-07T10:00:00Z'),
  };
}

const baseCheckOf = (state: PipelineState): BaseCheckOutput => state.outputs.baseCheck as BaseCheckOutput;

describe('base-check stage', () => {
  it('deploys the configured apps and their dependencies in order and records ok', async () => {
    const h = makeHarness();
    const state = await h.stage.execute(readyState(), makeCtx());

    expect(h.cli.deployApp.mock.calls.map((c) => c[1])).toEqual(DEPLOY_ORDER);
    expect(h.cli.runTests).not.toHaveBeenCalled();
    expect(baseCheckOf(state)).toMatchObject({ status: 'ok', baseSha: worktree.baseSha, apps: DEPLOY_ORDER });
    expect(baseCheckOf(state).cached).toBeUndefined();
    expect(state.currentStage).toBe('base-check');
    // The live environment replaces env-provision's `Creating` record.
    expect((state.outputs.environment as EnvironmentOutput).status).toBe('Running');
    expect(h.cacheEntries.has(worktree.baseSha)).toBe(true);
  });

  it('warms the verification setup cache so the later gates do not reinstall', async () => {
    const h = makeHarness();
    const state = await h.stage.execute(readyState(), makeCtx());
    expect(state.outputs.verificationSetup).toMatchObject({
      envId: 'env-9',
      activationInstalled: true,
      depsInstalled: DEPLOY_ORDER,
    });
  });

  it('stops the work item when main does not compile, and rewinds to worktree-setup', async () => {
    const cli = makeCliMock({
      deployApp: mock(async (_e: string, app: string): Promise<DeployAppResult[]> => {
        if (app === 'export-test') {
          return [{ app: 'Export Test', compiled: false, published: false, code: 'compile-failed', error: 'AA0181 Find()' }];
        }
        return [{ app, compiled: true, published: true }];
      }),
    });
    const h = makeHarness({ cli });
    const state = readyState();

    const err = await h.stage.execute(state, makeCtx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BaseCheckFailedError);
    expect((err as Error).message).toContain('base check failed');
    expect((err as Error).message).toContain('Export Test');
    // Compiler output stays out of the message: the processor routes on it.
    expect((err as Error).message).not.toContain('AA0181');

    expect(baseCheckOf(state)).toMatchObject({
      status: 'compile-failed',
      failures: [{ app: 'Export Test', code: 'compile-failed', error: 'AA0181 Find()' }],
    });
    expect(h.removeWorktree).toHaveBeenCalledTimes(1);
    expect(state.outputs.worktree).toBeUndefined();
    expect(state.currentStage).toBe('worktree-setup');
    expect(h.cacheEntries.size).toBe(0);
  });

  it('reports only the app that failed to compile, not the unpublished-sibling cascade', async () => {
    const cli = makeCliMock({
      deployApp: mock(async (_e: string, app: string): Promise<DeployAppResult[]> => {
        if (app === 'export') return [{ app: 'Export', compiled: false, published: false, code: 'compile-failed', error: 'AL0118' }];
        if (app === 'export-test') {
          return [{ app: 'Export Test', compiled: false, published: false, code: 'unpublished-sibling', error: 'Export is not installed' }];
        }
        return [{ app, compiled: true, published: true }];
      }),
    });
    const h = makeHarness({ cli });
    const state = readyState();
    await expect(h.stage.execute(state, makeCtx())).rejects.toBeInstanceOf(BaseCheckFailedError);
    expect(baseCheckOf(state).failures?.map((f) => f.app)).toEqual(['Export']);
  });

  it.each([
    ['symbol-fetch-failed', '503 Service Temporarily Unavailable'],
    ['publish-failed', 'Removing fields is not allowed'],
    [undefined, 'something went wrong'],
  ])('continues unchecked when the only red row is %p', async (code, error) => {
    const cli = makeCliMock({
      deployApp: mock(async (_e: string, app: string): Promise<DeployAppResult[]> => {
        if (app === 'export') return [{ app: 'Export', compiled: false, published: false, error, ...(code ? { code } : {}) }];
        return [{ app, compiled: true, published: true }];
      }),
    });
    const h = makeHarness({ cli });
    const state = await h.stage.execute(readyState(), makeCtx());

    expect(baseCheckOf(state).status).toBe('unchecked');
    expect(baseCheckOf(state).reason).toContain('Export');
    expect(state.outputs.worktree).toBeDefined();
    expect(h.removeWorktree).not.toHaveBeenCalled();
    expect(h.cacheEntries.size).toBe(0);
    expect(h.warnings.some((w) => w.startsWith('base-check:'))).toBe(true);
  });

  it('continues unchecked when the environment never comes up', async () => {
    const cli = makeCliMock({
      waitForRunning: mock(async () => {
        throw new Error('environment env-9 is Deleted');
      }),
    });
    const h = makeHarness({ cli });
    const state = await h.stage.execute(readyState(), makeCtx());

    expect(baseCheckOf(state)).toMatchObject({ status: 'unchecked', apps: DEPLOY_ORDER });
    expect(baseCheckOf(state).reason).toContain('Deleted');
    expect(cli.deployApp).not.toHaveBeenCalled();
  });

  it('rethrows when the stage signal is aborted', async () => {
    const ctrl = new AbortController();
    const cli = makeCliMock({
      waitForRunning: mock(async () => {
        ctrl.abort('timeout');
        throw new Error('aborted while waiting for Running');
      }),
    });
    const h = makeHarness({ cli });
    const state = readyState();
    await expect(h.stage.execute(state, makeCtx(ctrl.signal))).rejects.toThrow('aborted while waiting');
    expect(state.outputs.baseCheck).toBeUndefined();
  });

  it('does not check a worktree that already holds commits', async () => {
    const h = makeHarness({ getCurrentHeadSha: async () => 'fffffffffffff' });
    const state = await h.stage.execute(readyState(), makeCtx());

    expect(baseCheckOf(state).status).toBe('unchecked');
    expect(baseCheckOf(state).reason).toContain('no longer the base commit');
    expect(h.cli.waitForRunning).not.toHaveBeenCalled();
  });

  it('skips the deploy when another work item already compiled this commit', async () => {
    const first = makeHarness();
    await first.stage.execute(readyState(), makeCtx());
    const fingerprint = first.cacheEntries.get(worktree.baseSha)!;

    const { cache } = memoryCache([[worktree.baseSha, fingerprint]]);
    const second = makeHarness({ cache });
    const state = await second.stage.execute(readyState(), makeCtx());

    expect(baseCheckOf(state)).toMatchObject({ status: 'ok', cached: true });
    expect(second.cli.waitForRunning).not.toHaveBeenCalled();
    expect(second.cli.deployApp).not.toHaveBeenCalled();
  });

  it('does not trust a cached result for a different ruleset', async () => {
    const first = makeHarness();
    await first.stage.execute(readyState(), makeCtx());
    const { cache } = memoryCache([[worktree.baseSha, first.cacheEntries.get(worktree.baseSha)!]]);

    const second = makeHarness({ cache, config: { ...baseConfig, continiaRuleset: 'Banking Rulesets/.cli-ruleset.json' } });
    await second.stage.execute(readyState(), makeCtx());
    expect(second.cli.deployApp).toHaveBeenCalledTimes(DEPLOY_ORDER.length);
  });

  it('leaves out a configured app the repo does not have', async () => {
    const h = makeHarness({ config: { ...baseConfig, baseCheckAppPaths: ['export', 'psp'] } });
    const state = await h.stage.execute(readyState(), makeCtx());

    expect(baseCheckOf(state)).toMatchObject({ status: 'ok', apps: ['permission-sets', 'base-application', 'export'] });
    expect(h.warnings.some((w) => w.includes('psp'))).toBe(true);
  });

  it('does nothing on a resume whose commit was already checked green', async () => {
    const h = makeHarness();
    const state = readyState();
    state.outputs.baseCheck = {
      status: 'ok', baseSha: worktree.baseSha, apps: DEPLOY_ORDER, checkedAt: '2026-07-07T09:00:00Z',
    } satisfies BaseCheckOutput;
    await h.stage.execute(state, makeCtx());

    expect(h.cli.waitForRunning).not.toHaveBeenCalled();
    expect(baseCheckOf(state).checkedAt).toBe('2026-07-07T09:00:00Z');
  });

  it('checks again after a failed check once the worktree is on a new commit', async () => {
    const h = makeHarness();
    const state = readyState();
    state.outputs.baseCheck = {
      status: 'compile-failed', baseSha: 'oldoldold', apps: DEPLOY_ORDER, checkedAt: '2026-07-07T09:00:00Z',
    } satisfies BaseCheckOutput;
    await h.stage.execute(state, makeCtx());
    expect(baseCheckOf(state)).toMatchObject({ status: 'ok', baseSha: worktree.baseSha });
  });
});

describe('createFileBaseCheckCache', () => {
  it('remembers a commit per fingerprint and survives a missing directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'base-check-'));
    try {
      const cache = createFileBaseCheckCache(join(dir, 'nested'));
      expect(cache.has('sha1', 'fp')).toBe(false);
      cache.put('sha1', 'fp');
      expect(cache.has('sha1', 'fp')).toBe(true);
      expect(cache.has('sha1', 'other')).toBe(false);
      expect(cache.has('sha2', 'fp')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
