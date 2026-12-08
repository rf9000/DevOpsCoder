import { describe, it, expect, mock } from 'bun:test';
import {
  findEnvironmentDeployFailure,
  isSiblingRace,
  prepareVerification,
  runVerificationRound,
  type PrepareVerificationArgs,
  type RunVerificationRoundArgs,
  type VerificationSetupCache,
} from '../../../src/pipeline/stages/_verification.ts';
import { createLogger, type Logger } from '../../../src/utils/logger.ts';
import type { ContiniaCli } from '../../../src/services/continia-cli.ts';
import type { AppConfig, EnvironmentOutput, WorktreeContext } from '../../../src/types/index.ts';
import type { DiscoveredTestCodeunit } from '../../../src/utils/al-test-discovery.ts';
import type { AlApp } from '../../../src/utils/al-app-graph.ts';

const worktree: WorktreeContext = {
  path: '/repos/.worktrees/wi-101-fix-login',
  branch: 'agent/wi-101-fix-login',
  baseSha: 'abc123',
};

const environment: EnvironmentOutput = {
  envId: 'env-9',
  name: 'wi-101-fix-login',
  url: 'https://bc/env-9',
  status: 'Running',
  createdAt: '2026-07-07T10:00:00Z',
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
  continiaAppPaths: ['App'],
  continiaTestAppPaths: ['Test'],
  maxTestFixAttempts: 2,
  continiaTestTimeoutS: 600,
  dryRun: false,
  skipBuildTest: false, testSelection: 'all', maxTestCodeunits: 0,
  costLogPath: '.state/cost-ledger.jsonl',
};

const codeunit: DiscoveredTestCodeunit = {
  id: 148001,
  name: 'Tests A',
  file: `${worktree.path}/Test/A.al`,
};
const codeunitInUnrelatedApp: DiscoveredTestCodeunit = {
  id: 148002,
  name: 'Tests B',
  file: `${worktree.path}/Test/B.al`,
};

/**
 * `tests/integration/_continia-fake.ts` is cast to `ContiniaCli`, which hides
 * the `.mock` handles these tests read, and has no per-method override hook —
 * hence a local factory shaped the same way as `build-and-test.test.ts`'s.
 */
function makeCliMock(overrides: Record<string, unknown> = {}) {
  return {
    createEnvironment: mock(async () => ({ id: 'env-9', status: 'Draft' })),
    startEnvironment: mock(async () => {}),
    getEnvironment: mock(async () => ({ id: 'env-9', status: 'Running' })),
    waitForRunning: mock(async () => ({ id: 'env-9', status: 'Running', url: 'https://bc/env-9' })),
    installAppById: mock(async () => {}),
    installDependencies: mock(async () => ({ skippedCount: 0, symbolsMissingCount: 0 })),
    previewDependencies: mock(async (): Promise<string[]> => []),
    downloadSymbols: mock(async () => {}),
    deployApp: mock(async (_e: string, app: string) => [{ app, compiled: true, published: true }]),
    runTests: mock(async () => ({
      status: 'completed',
      passed: true,
      summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      tests: [{ name: 'T', result: 'Pass' }],
    })),
    ...overrides,
  };
}

const silentLogger: Logger = {
  ...createLogger(),
  info: () => {},
  warn: () => {},
};

function makeBaseArgs(): PrepareVerificationArgs {
  return {
    config: baseConfig,
    continiaCli: makeCliMock() as unknown as ContiniaCli,
    logger: silentLogger,
    worktree,
    environment,
    cache: {} as VerificationSetupCache,
    discoverTestCodeunits: async () => [codeunit],
    getChangedFiles: async () => [],
    discoverAlApps: () => [],
  };
}

function makeRoundArgs(): RunVerificationRoundArgs {
  return {
    continiaCli: makeCliMock() as unknown as ContiniaCli,
    env: environment,
    worktree,
    appPaths: ['App'],
    codeunits: [codeunit],
    config: baseConfig,
    attempt: 0,
  };
}

describe('prepareVerification', () => {
  it('returns a skipReason instead of throwing when discovery finds nothing', async () => {
    const setup = await prepareVerification({
      ...makeBaseArgs(),
      discoverTestCodeunits: async () => [],
    });
    expect(setup.skipReason).toMatch(/no test codeunits discovered/);
    expect(setup.codeunits).toEqual([]);
  });

  it('returns a skipReason instead of throwing when selection is empty', async () => {
    const base = makeBaseArgs();
    const setup = await prepareVerification({
      ...base,
      discoverTestCodeunits: async () => [codeunitInUnrelatedApp],
      getChangedFiles: async () => ['totally/unrelated.al'],
      config: { ...base.config, testSelection: 'changed' },
    });
    expect(setup.skipReason).toMatch(/no test codeunits selected/);
    expect(setup.codeunits).toEqual([]);
  });

  it('skips a deps install for an appPath already in the cache', async () => {
    const cli = makeCliMock();
    await prepareVerification({
      ...makeBaseArgs(),
      continiaCli: cli as unknown as ContiniaCli,
      cache: { envId: environment.envId, depsInstalled: ['App'] },
    });
    const installedPaths = cli.installDependencies.mock.calls.map((c: unknown[]) => c[1]);
    expect(installedPaths).not.toContain('App');
  });

  it('records newly installed appPaths back into the cache', async () => {
    const cache: VerificationSetupCache = { depsInstalled: [] };
    await prepareVerification({ ...makeBaseArgs(), cache });
    expect(cache.depsInstalled).toContain('App');
    expect(cache.activationInstalled).toBe(true);
    expect(cache.envId).toBe(environment.envId);
  });

  it('skips the activation-app install when the cache says it already ran', async () => {
    const cli = makeCliMock();
    await prepareVerification({
      ...makeBaseArgs(),
      continiaCli: cli as unknown as ContiniaCli,
      cache: { envId: environment.envId, activationInstalled: true },
    });
    expect(cli.installAppById.mock.calls).toHaveLength(0);
  });

  // env-provision legitimately recreates an environment on a resumed WI (Plan
  // 12): wrong BC version, another WI's name, terminal status, or a version it
  // cannot establish. Honouring a cache from the dead environment would skip
  // the activation app and Continia Finance on the fresh one, and the resulting
  // publish failure would be blamed on an app that is not at fault.
  it('treats a cache populated against another environment as cold', async () => {
    const cli = makeCliMock();
    const cache: VerificationSetupCache = {
      envId: 'env-old',
      activationInstalled: true,
      localizationInstalled: true,
      depsInstalled: ['App'],
    };
    await prepareVerification({
      ...makeBaseArgs(),
      continiaCli: cli as unknown as ContiniaCli,
      environment: { ...environment, envId: 'env-new' },
      cache,
    });

    expect(cli.installAppById.mock.calls).toHaveLength(1);
    const installedPaths = cli.installDependencies.mock.calls.map((c: unknown[]) => c[1]);
    expect(installedPaths).toContain('App');
    expect(cache.envId).toBe('env-new');
    expect(cache.depsInstalled).toEqual(['App']);
  });

  // WI 85247: `deps install banking-w1` fetched the released 29.1.0.0 Banking
  // chain from the catalogue, and the branch's 29.0.0.0 Permission Sets could
  // then not be published under it.
  describe('when a deps install would fetch an app this repo builds', () => {
    const appGraph: AlApp[] = [
      {
        dir: 'banking-w1',
        name: 'Continia Banking (W1)',
        dependencies: ['Continia Banking - Import', 'Continia Banking', 'Continia Finance'],
        dependencyIds: {
          'Continia Banking - Import': 'id-import',
          'Continia Banking': 'id-banking',
          'Continia Finance': 'id-finance',
        },
      },
      { dir: 'import', name: 'Continia Banking - Import', dependencies: ['Continia Banking'] },
      { dir: 'App', name: 'Continia Banking', dependencies: ['Continia Core'], dependencyIds: { 'Continia Core': 'id-core' } },
      { dir: 'external/Continia Finance/00_Base_App', name: 'Continia Finance', dependencies: [] },
    ];

    it('installs only the non-repo dependencies, by id, and never the full deps install', async () => {
      const cli = makeCliMock({
        previewDependencies: mock(async (_e: string, app: string) =>
          app === 'banking-w1' ? ['Continia Banking - Import', 'Continia Banking', 'Continia Finance'] : [],
        ),
      });
      await prepareVerification({
        ...makeBaseArgs(),
        continiaCli: cli as unknown as ContiniaCli,
        discoverAlApps: () => appGraph,
      });

      const byId = cli.installAppById.mock.calls.map((c: unknown[]) => c[1]);
      expect(byId).toContain('id-finance');
      expect(byId).not.toContain('id-import');
      expect(byId).not.toContain('id-banking');
      const fullInstalls = cli.installDependencies.mock.calls.map((c: unknown[]) => c[1]);
      expect(fullInstalls).not.toContain('banking-w1');
      // An app whose preview names no repo app keeps the ordinary install.
      expect(fullInstalls).toContain('App');
    });

    // Banking main moved to Continia 30.0 dependencies while still on BC 29.
    // Without a version the CLI picks the highest build of the environment's
    // own major (Connector App 29.3.0.0), and the compile then refuses it.
    describe('with a dependency version in app.json', () => {
      const graph: AlApp[] = [
        {
          dir: 'App',
          name: 'Continia Banking',
          dependencies: ['Continia Banking - Permission Sets', 'Continia Connector App'],
          dependencyIds: { 'Continia Banking - Permission Sets': 'id-perm', 'Continia Connector App': 'id-connector' },
          dependencyVersions: { 'Continia Connector App': '30.0.0.0' },
        },
        { dir: 'permission-sets', name: 'Continia Banking - Permission Sets', dependencies: [] },
      ];
      const preview = (): ReturnType<typeof mock> =>
        mock(async (_e: string, app: string) =>
          app === 'App' ? ['Continia Banking - Permission Sets', 'Continia Connector App'] : [],
        );
      const connectorVersions = (cli: ReturnType<typeof makeCliMock>): Array<string | undefined> =>
        cli.installAppById.mock.calls
          .filter((c: unknown[]) => c[1] === 'id-connector')
          .map((c: unknown[]) => (c[2] as { appVersion?: string }).appVersion);

      it('installs the external at the version app.json requires', async () => {
        const cli = makeCliMock({ previewDependencies: preview() });
        await prepareVerification({
          ...makeBaseArgs(),
          continiaCli: cli as unknown as ContiniaCli,
          discoverAlApps: () => graph,
        });
        expect(connectorVersions(cli)).toEqual(['30.0.0.0']);
      });

      it('falls back to an unversioned install when that version cannot be installed', async () => {
        const warnings: string[] = [];
        const cli = makeCliMock({
          previewDependencies: preview(),
          installAppById: mock(async (_e: string, _id: string, o: { appVersion?: string }) => {
            if (o.appVersion) throw new Error('no app matching id=id-connector version=30.0.0.0');
          }),
        });
        await prepareVerification({
          ...makeBaseArgs(),
          continiaCli: cli as unknown as ContiniaCli,
          discoverAlApps: () => graph,
          logger: { ...silentLogger, warn: (m: string) => warnings.push(m) },
        });
        expect(connectorVersions(cli)).toEqual(['30.0.0.0', undefined]);
        expect(warnings.some((w) => w.includes('Continia Connector App') && w.includes('30.0.0.0'))).toBe(true);
      });
    });

    it('warns and skips an external whose app.json entry carries no id', async () => {
      const warnings: string[] = [];
      const cli = makeCliMock({
        previewDependencies: mock(async (_e: string, app: string) =>
          app === 'banking-w1' ? ['Continia Banking', 'Mystery App'] : [],
        ),
      });
      await prepareVerification({
        ...makeBaseArgs(),
        continiaCli: cli as unknown as ContiniaCli,
        discoverAlApps: () => appGraph,
        logger: { ...silentLogger, warn: (m: string) => warnings.push(m) },
      });

      expect(warnings.some((w) => w.includes("'Mystery App'"))).toBe(true);
      expect(cli.installDependencies.mock.calls.map((c: unknown[]) => c[1])).not.toContain('banking-w1');
    });
  });

  it('treats a legacy cache carrying no envId as cold', async () => {
    const cli = makeCliMock();
    const cache: VerificationSetupCache = {
      activationInstalled: true,
      localizationInstalled: true,
      depsInstalled: ['App'],
    };
    await prepareVerification({
      ...makeBaseArgs(),
      continiaCli: cli as unknown as ContiniaCli,
      cache,
    });

    expect(cli.installAppById.mock.calls).toHaveLength(1);
    const installedPaths = cli.installDependencies.mock.calls.map((c: unknown[]) => c[1]);
    expect(installedPaths).toContain('App');
    expect(cache.envId).toBe(environment.envId);
  });
});

describe('runVerificationRound', () => {
  it('returns environmentBlocker instead of throwing on a non-fixable deploy code', async () => {
    const cli = makeCliMock({
      deployApp: mock(async () => [
        { app: 'App', compiled: false, published: false, code: 'symbol-fetch-failed', error: 'no symbols' },
      ]),
    });
    const res = await runVerificationRound({
      ...makeRoundArgs(),
      continiaCli: cli as unknown as ContiniaCli,
    });
    expect(res.environmentBlocker?.code).toBe('symbol-fetch-failed');
    expect(res.output.passed).toBe(false);
    expect(res.output.testRuns).toEqual([]);
  });

  it('returns a failure for a compile error, with no environmentBlocker', async () => {
    const cli = makeCliMock({
      deployApp: mock(async () => [
        { app: 'App', compiled: false, published: false, code: 'compile-failed', error: 'AL0118' },
      ]),
    });
    const res = await runVerificationRound({
      ...makeRoundArgs(),
      continiaCli: cli as unknown as ContiniaCli,
    });
    expect(res.environmentBlocker).toBeUndefined();
    expect(res.failure?.compiled).toBe(false);
    expect(res.output.passed).toBe(false);
  });

  it('returns no failure when every app compiles and every codeunit passes', async () => {
    const res = await runVerificationRound(makeRoundArgs());
    expect(res.failure).toBeUndefined();
    expect(res.output.passed).toBe(true);
    expect(res.output.compiled).toBe(true);
  });

  it('redeploys once the environment settles when a just-published sibling is reported missing', async () => {
    const base = { app: 'Continia Software_Continia Banking', compiled: true, published: true };
    const race = {
      app: 'Continia Software_Continia Banking - Base App - Test Suite',
      compiled: false,
      published: false,
      code: 'unpublished-sibling',
      error: 'Cannot compile: Continia Software_Continia Banking 29.0.0.0 (Continia Software_Continia Banking is not published on env env-9; deploy it first)',
    };
    const testOk = { ...race, compiled: true, published: true, code: undefined, error: undefined };
    const queue = [[base], [race], [testOk]];
    const deployApp = mock(async () => queue.shift()!);
    const sleeps: number[] = [];
    const res = await runVerificationRound({
      ...makeRoundArgs(),
      appPaths: ['base-application', 'base-application-test'],
      continiaCli: makeCliMock({ deployApp }) as unknown as ContiniaCli,
      sleep: async (ms) => { sleeps.push(ms); },
      siblingRetryDelaysMs: [5, 10],
    });
    expect(deployApp).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([5]);
    expect(res.environmentBlocker).toBeUndefined();
    expect(res.output.compiled).toBe(true);
  });

  it('does not retry an unpublished-sibling for an app this round never published', async () => {
    const deployApp = mock(async () => [
      { app: 'Test', compiled: false, published: false, code: 'unpublished-sibling', error: 'Continia Software_Continia Banking - Export is not published on env' },
    ]);
    const res = await runVerificationRound({
      ...makeRoundArgs(),
      continiaCli: makeCliMock({ deployApp }) as unknown as ContiniaCli,
      sleep: async () => {},
    });
    expect(deployApp).toHaveBeenCalledTimes(1);
    expect(res.environmentBlocker?.code).toBe('unpublished-sibling');
  });
});

describe('isSiblingRace', () => {
  it('matches the whole app name, so a prefix app never counts', () => {
    const row = { app: 'T', compiled: false, published: false, code: 'unpublished-sibling', error: 'Continia Software_Continia Banking - Export is not published' };
    expect(isSiblingRace([row], new Set(['Continia Software_Continia Banking']))).toBe(false);
    expect(isSiblingRace([row], new Set(['Continia Software_Continia Banking - Export']))).toBe(true);
  });
});

describe('findEnvironmentDeployFailure', () => {
  const sibling = {
    app: 'Banking - Test',
    compiled: false,
    published: false,
    code: 'unpublished-sibling',
    error: 'Continia Banking is not published',
  };

  it('blames the environment when no failure is coder-fixable', () => {
    expect(findEnvironmentDeployFailure([{ app: 'Banking', compiled: true, published: true }, sibling])).toBe(sibling);
  });

  it('returns none when a compile failure explains the unpublished sibling', () => {
    const compileFailed = { app: 'Banking', compiled: false, published: false, code: 'compile-failed', error: 'AL0118' };
    expect(findEnvironmentDeployFailure([compileFailed, sibling])).toBeUndefined();
  });

  it('treats a failed row without a code as coder-fixable', () => {
    expect(findEnvironmentDeployFailure([{ app: 'Banking', compiled: false, published: false }, sibling])).toBeUndefined();
  });
});
