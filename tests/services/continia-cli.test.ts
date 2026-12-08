import { describe, it, expect, mock } from 'bun:test';
import { resolve, join } from 'path';
import {
  createContiniaCli,
  ContiniaCliError,
  CONTINIA_TOKEN_ENV_VAR,
  CONTINIA_AUTH_METHOD_ENV_VAR,
  AUTH_FAILURE,
  continiaProcessEnv,
  DEFAULT_TEST_RUN_TIMEOUT_S,
  ACTIVATION_APP_ID,
  pickAdminUser,
  type ExecFn,
  type ExecResult,
} from '../../src/services/continia-cli.ts';
import type { AppConfig } from '../../src/types/index.ts';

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
  continiaApiToken: 'secret-token', continiaAuthMethod: 'api-token',
  continiaAppPaths: ['Core/Cloud'],
  continiaTestAppPaths: ['Core/Cloud'],
  maxTestFixAttempts: 2,
  continiaTestTimeoutS: 600,
  dryRun: false,
  skipBuildTest: false, testSelection: 'all', maxTestCodeunits: 0, costLogPath: '.state/cost-ledger.jsonl',
};

const WORKTREE = resolve('/repos/.worktrees/wi-101-fix');

interface RecordedCall {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

/** Exec mock that pops queued results (or throws queued Errors) per call. */
function makeExec(results: Array<ExecResult | Error>) {
  const calls: RecordedCall[] = [];
  const exec: ExecFn = async (argv, opts) => {
    calls.push({ argv, cwd: opts.cwd, env: opts.env });
    const next = results.shift();
    if (next === undefined) throw new Error('exec mock exhausted');
    if (next instanceof Error) throw next;
    return next;
  };
  return { exec, calls };
}

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: '' });

function makeCli(results: Array<ExecResult | Error>, config: AppConfig = baseConfig) {
  const { exec, calls } = makeExec(results);
  const sleeps: number[] = [];
  const cli = createContiniaCli({
    config,
    exec,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return { cli, calls, sleeps };
}

const opts = { worktreePath: WORKTREE };

describe('createContiniaCli', () => {
  it('resolves a relative CONTINIA_CLI_PATH against the worktree', async () => {
    const { cli, calls } = makeCli([ok('{"id":"env-1","status":"Draft"}')]);
    await cli.createEnvironment('wi-101-fix', 'prof-1', opts);
    expect(calls[0]?.argv[0]).toBe(resolve(WORKTREE, '.tools/continia.exe'));
  });

  it('uses an absolute CONTINIA_CLI_PATH as-is', async () => {
    const abs = resolve('/opt/continia/continia.exe');
    const { cli, calls } = makeCli(
      [ok('{"id":"env-1","status":"Draft"}')],
      { ...baseConfig, continiaCliPath: abs },
    );
    await cli.createEnvironment('n', 'p', opts);
    expect(calls[0]?.argv[0]).toBe(abs);
  });

  it('forwards the API token into the spawned process env', async () => {
    const { cli, calls } = makeCli([ok('{"id":"env-1","status":"Draft"}')]);
    await cli.createEnvironment('n', 'p', opts);
    expect(calls[0]?.env[CONTINIA_TOKEN_ENV_VAR]).toBe('secret-token');
    expect(calls[0]?.env[CONTINIA_AUTH_METHOD_ENV_VAR]).toBe('api-token');
  });

  it('azure-ad mode sets the method and sends no token, even a leftover one', async () => {
    const { cli, calls } = makeCli(
      [ok('{"id":"env-1","status":"Draft"}')],
      { ...baseConfig, continiaAuthMethod: 'azure-ad' },
    );
    await cli.createEnvironment('n', 'p', opts);
    expect(calls[0]?.env[CONTINIA_AUTH_METHOD_ENV_VAR]).toBe('azure-ad');
    expect(CONTINIA_TOKEN_ENV_VAR in (calls[0]?.env ?? {})).toBe(false);
  });

  it('continiaProcessEnv drops a token inherited from the base env in azure-ad mode', () => {
    const env = continiaProcessEnv(
      { continiaApiToken: 'x', continiaAuthMethod: 'azure-ad' },
      { PATH: '/bin', [CONTINIA_TOKEN_ENV_VAR]: 'stale' },
    );
    expect(env).toEqual({ PATH: '/bin', [CONTINIA_AUTH_METHOD_ENV_VAR]: 'azure-ad' });
  });

  it('appends a renew hint naming the credential on a 401', async () => {
    const { cli } = makeCli(
      [{ exitCode: 1, stdout: '', stderr: 'Response status code does not indicate success: 401 (Unauthorized).' }],
      { ...baseConfig, continiaAuthMethod: 'azure-ad' },
    );
    await expect(cli.createEnvironment('n', 'p', opts)).rejects.toThrow(/continia auth login/);
  });

  it('AUTH_FAILURE ignores an alc line number of 401', () => {
    expect(AUTH_FAILURE.test('src/Foo.al(401,5): error AL0118')).toBe(false);
    expect(AUTH_FAILURE.test('HTTP 401')).toBe(true);
    expect(AUTH_FAILURE.test('status code 401')).toBe(true);
  });

  it('createEnvironment builds the right argv and parses id/name/status', async () => {
    const { cli, calls } = makeCli([
      ok('{"id":"env-9","name":"wi-101","status":"Draft","url":"https://bc/env-9"}'),
    ]);
    const env = await cli.createEnvironment('wi-101', 'prof-1', opts);
    expect(calls[0]?.argv.slice(1)).toEqual([
      'env', 'create', '--name', 'wi-101', '--profile', 'prof-1', '--json',
    ]);
    expect(calls[0]?.cwd).toBe(WORKTREE);
    expect(env).toEqual({ id: 'env-9', name: 'wi-101', status: 'Draft', url: 'https://bc/env-9' });
  });

  it('accepts envId as an alternative id field name (lenient parsing)', async () => {
    const { cli } = makeCli([ok('{"envId":"env-2","status":"Draft"}')]);
    const env = await cli.createEnvironment('n', 'p', opts);
    expect(env.id).toBe('env-2');
  });

  it('startEnvironment is fire-and-forget (no JSON parsing)', async () => {
    const { cli, calls } = makeCli([ok('Starting environment env-1...')]);
    await cli.startEnvironment('env-1', opts);
    expect(calls[0]?.argv.slice(1)).toEqual(['env', 'start', 'env-1']);
  });

  it('throws ContiniaCliError with stderr on non-zero exit of a non-test command', async () => {
    const { cli } = makeCli([{ exitCode: 3, stdout: '', stderr: 'no such environment' }]);
    let caught: unknown;
    try {
      await cli.getEnvironment('env-x', opts);
    } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(ContiniaCliError);
    expect((caught as ContiniaCliError).exitCode).toBe(3);
    expect((caught as ContiniaCliError).message).toContain('no such environment');
  });

  it('wraps a spawn failure as ContiniaCliError with exitCode -1', async () => {
    const { cli } = makeCli([new Error('ENOENT')]);
    let caught: unknown;
    try {
      await cli.getEnvironment('env-x', opts);
    } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(ContiniaCliError);
    expect((caught as ContiniaCliError).exitCode).toBe(-1);
    expect((caught as ContiniaCliError).message).toContain('ENOENT');
  });

  it('throws ContiniaCliError on invalid JSON from a JSON command', async () => {
    const { cli } = makeCli([ok('this is not json')]);
    await expect(cli.getEnvironment('env-x', opts)).rejects.toThrow(/invalid JSON/);
  });

  it('installDependencies and downloadSymbols use deps subcommands from the worktree', async () => {
    const { cli, calls } = makeCli([ok('{}'), ok('{}')]);
    await cli.installDependencies('env-1', 'Core/Cloud', opts);
    await cli.downloadSymbols('env-1', 'Core/Cloud', opts);
    expect(calls[0]?.argv.slice(1)).toEqual(['deps', 'install', 'env-1', 'Core/Cloud', '--json']);
    expect(calls[1]?.argv.slice(1)).toEqual(['deps', 'download', 'env-1', 'Core/Cloud', '--json']);
    expect(calls[0]?.cwd).toBe(WORKTREE);
  });

  it('installAppById uses deps install-by-id with the app GUID', async () => {
    const { cli, calls } = makeCli([ok('{}')]);
    await cli.installAppById('env-1', ACTIVATION_APP_ID, opts);
    expect(calls[0]?.argv.slice(1)).toEqual([
      'deps', 'install-by-id', 'env-1', ACTIVATION_APP_ID, '--json',
    ]);
  });

  it('installAppById passes a required version as --app-version', async () => {
    const { cli, calls } = makeCli([ok('{}')]);
    await cli.installAppById('env-1', 'id-connector', { ...opts, appVersion: '30.0.0.0' });
    expect(calls[0]?.argv.slice(1)).toEqual([
      'deps', 'install-by-id', 'env-1', 'id-connector', '--app-version', '30.0.0.0', '--json',
    ]);
  });

  it('installDependencies surfaces skipped deps and symbol gaps as counts', async () => {
    const { cli } = makeCli([
      ok('{"installed":["A"],"skipped":[{"id":"B"}],"symbolsMissing":["C","D"]}'),
    ]);
    const info = await cli.installDependencies('env-1', 'Core/Cloud', opts);
    expect(info).toEqual({ skippedCount: 1, symbolsMissingCount: 2 });
  });

  it('previewDependencies dry-runs deps install and returns the wouldInstall names', async () => {
    const { cli, calls } = makeCli([
      ok('{"success":true,"alreadySatisfied":["Continia Core"],"wouldInstall":["Continia Banking",7,"Continia Finance"]}'),
    ]);
    const names = await cli.previewDependencies('env-1', 'banking-w1', opts);
    expect(calls[0]?.argv.slice(1)).toEqual(['deps', 'install', 'env-1', 'banking-w1', '--dry-run', '--json']);
    expect(names).toEqual(['Continia Banking', 'Continia Finance']);
  });

  it('previewDependencies returns nothing when the CLI omits wouldInstall', async () => {
    const { cli } = makeCli([ok('{"success":true}')]);
    expect(await cli.previewDependencies('env-1', 'banking-w1', opts)).toEqual([]);
  });

  it('installDependencies returns zero counts when the CLI omits the arrays', async () => {
    const { cli } = makeCli([ok('{}')]);
    const info = await cli.installDependencies('env-1', 'Core/Cloud', opts);
    expect(info).toEqual({ skippedCount: 0, symbolsMissingCount: 0 });
  });

  describe('deployApp', () => {
    it('deploys one absolute app path with --allow-downgrade from the worktree root; never --workspace-root, --with-deps or --all', async () => {
      const { cli, calls } = makeCli([
        ok('[{"app":"Continia_Core","compiled":true,"published":true}]'),
      ]);
      const result = await cli.deployApp('env-1', 'Core/Cloud', opts);
      const call = calls[0]!;
      const absApp = resolve(WORKTREE, 'Core/Cloud');
      expect(call.cwd).toBe(WORKTREE);
      expect(call.argv.slice(1)).toEqual([
        'deploy', 'env-1', absApp, '--unpublish-dependents', '--allow-downgrade', '--json',
      ]);
      expect(call.argv).not.toContain('--workspace-root');
      expect(call.argv).not.toContain('--with-deps');
      expect(call.argv).not.toContain('--all');
      expect(result).toEqual([{ app: 'Continia_Core', compiled: true, published: true }]);
    });

    it('omits --unpublish-dependents when continiaUnpublishDependents is false', async () => {
      const { cli, calls } = makeCli(
        [ok('[{"app":"A","compiled":true,"published":true}]')],
        { ...baseConfig, continiaUnpublishDependents: false },
      );
      await cli.deployApp('env-1', 'Core/Cloud', opts);
      expect(calls[0]!.argv).not.toContain('--unpublish-dependents');
    });

    it('redeploys without --unpublish-dependents when the sweep hits a dependent that is not installed', async () => {
      const sweepFailed = JSON.stringify({
        success: false,
        error: {
          code: 'unpublish-sweep-failed',
          message: 'Automation API dependent sweep failed: Uninstall failed for Continia Approval: The extension Continia Approval is not installed.',
        },
      });
      const { cli, calls } = makeCli([
        { exitCode: 1, stdout: sweepFailed, stderr: '' },
        ok('[{"app":"A","compiled":true,"published":true}]'),
      ]);
      const result = await cli.deployApp('env-1', 'Core/Cloud', opts);
      expect(calls).toHaveLength(2);
      expect(calls[0]!.argv).toContain('--unpublish-dependents');
      expect(calls[1]!.argv).not.toContain('--unpublish-dependents');
      expect(result).toEqual([{ app: 'A', compiled: true, published: true }]);
    });

    it('keeps any other sweep failure as the result', async () => {
      const sweepFailed = JSON.stringify({
        success: false,
        error: { code: 'unpublish-sweep-failed', message: 'Uninstall failed: HTTP 500' },
      });
      const { cli, calls } = makeCli([{ exitCode: 1, stdout: sweepFailed, stderr: '' }]);
      const result = await cli.deployApp('env-1', 'Core/Cloud', opts);
      expect(calls).toHaveLength(1);
      expect(result[0]!.code).toBe('unpublish-sweep-failed');
    });

    // WI 85247: BC refused the downgrade at publish time despite --allow-downgrade,
    // and the CLI coded it publish-failed — which the fix loop took as coder-fixable.
    it('re-codes a publish-time downgrade refusal as higher-version-installed', async () => {
      const rows = JSON.stringify([
        {
          app: 'Continia Software_Continia Banking - Permission Sets',
          compiled: true,
          published: false,
          code: 'publish-failed',
          error: "Publishing failed due to 'Cannot install the extension Continia Banking - Permission Sets by Continia Software 29.0.0.0 because a newer version 29.1.0.0 was already installed.'. The original extensions have been restored.\r\n\r\n",
        },
        { app: 'Continia Software_Continia Approval', compiled: false, published: false, code: 'unpublished-sibling', error: 'not published' },
      ]);
      const { cli } = makeCli([{ exitCode: 1, stdout: rows, stderr: '' }]);
      const result = await cli.deployApp('env-1', 'permission-sets', opts);
      expect(result[0]!.code).toBe('higher-version-installed');
      expect(result[0]!.error).toContain('newer version 29.1.0.0');
      expect(result[1]!.code).toBe('unpublished-sibling');
    });

    it('leaves any other publish-failed row coder-fixable', async () => {
      const rows = JSON.stringify([
        { app: 'A', compiled: true, published: false, code: 'publish-failed', error: 'AL0126 method not found' },
      ]);
      const { cli } = makeCli([{ exitCode: 1, stdout: rows, stderr: '' }]);
      const result = await cli.deployApp('env-1', 'Core/Cloud', opts);
      expect(result[0]!.code).toBe('publish-failed');
    });

    it('passes --sync-mode only when continiaSyncMode is set', async () => {
      const { cli, calls } = makeCli(
        [ok('[{"app":"A","compiled":true,"published":true}]')],
        { ...baseConfig, continiaSyncMode: 'ForceSync' },
      );
      await cli.deployApp('env-1', 'Core/Cloud', opts);
      expect(calls[0]!.argv.slice(1)).toEqual([
        'deploy', 'env-1', resolve(WORKTREE, 'Core/Cloud'), '--sync-mode', 'ForceSync', '--unpublish-dependents', '--allow-downgrade', '--json',
      ]);
    });

    it('passes --ruleset resolved against the worktree when continiaRuleset is set', async () => {
      const { cli, calls } = makeCli(
        [ok('[{"app":"A","compiled":true,"published":true}]')],
        { ...baseConfig, continiaRuleset: 'Banking Rulesets/.cli-ruleset.json' },
      );
      await cli.deployApp('env-1', 'Core/Cloud', opts);
      expect(calls[0]!.argv.slice(1)).toEqual([
        'deploy', 'env-1', resolve(WORKTREE, 'Core/Cloud'),
        '--ruleset', resolve(WORKTREE, 'Banking Rulesets/.cli-ruleset.json'),
        '--unpublish-dependents', '--allow-downgrade', '--json',
      ]);
    });

    // The CLI resolves the positional appPath against --workspace-root (default
    // cwd), so the same relative path in both slots was joined onto itself
    // ("permission-sets/permission-sets" -> "No app.json found").
    it('never emits a path whose app segment is doubled onto the workspace root', async () => {
      const { cli, calls } = makeCli([ok('[]')]);
      await cli.deployApp('env-1', 'permission-sets', opts);
      const argv = calls[0]!.argv;
      for (const arg of argv.slice(1)) {
        expect(arg).not.toContain(join('permission-sets', 'permission-sets'));
      }
      expect(argv).toContain(resolve(WORKTREE, 'permission-sets'));
    });

    it('passes an already-absolute app path through unchanged', async () => {
      const { cli, calls } = makeCli([ok('[]')]);
      const abs = resolve(WORKTREE, 'Core/Cloud');
      await cli.deployApp('env-1', abs, opts);
      expect(calls[0]!.argv.slice(1)).toEqual([
        'deploy', 'env-1', abs, '--unpublish-dependents', '--allow-downgrade', '--json',
      ]);
    });

    it('a result entry with an error is a valid result, not an exception', async () => {
      const { cli } = makeCli([
        ok('[{"app":"X","compiled":false,"published":false,"error":"AL0118: missing symbol"}]'),
      ]);
      const result = await cli.deployApp('env-1', 'Core/Cloud', opts);
      expect(result[0]?.compiled).toBe(false);
      expect(result[0]?.error).toContain('AL0118');
    });

    // The real CLI exits 1 on a failed deploy and still writes the per-app rows
    // to stdout. Those rows carry `code` and alc's full output in `error` — the
    // only copy of why the build broke. Throwing on the exit code alone
    // destroyed it and turned a fixable red round into a terminal pipeline stop.
    it('exit 1 with per-app failure rows on stdout is a red result, not an exception', async () => {
      const { cli } = makeCli([
        {
          exitCode: 1,
          stdout: JSON.stringify([
            { app: 'Continia Software_Continia Banking - Export', compiled: false, published: false,
              code: 'compile-failed',
              error: "Export/src/Foo.al(12,5): error AL0118: The name 'Bar' does not exist" },
          ]),
          stderr: 'Error: Compilation failed for Continia Software_Continia Banking - Export',
        },
      ]);
      const result = await cli.deployApp('env-1', 'export', opts);
      expect(result).toHaveLength(1);
      expect(result[0]?.compiled).toBe(false);
      expect(result[0]?.code).toBe('compile-failed');
      expect(result[0]?.error).toContain('AL0118');
    });

    // A run that never reaches the per-app loop emits one object, not an array.
    it('exit 1 with a run-level failure object becomes a single failed row carrying the code', async () => {
      const { cli } = makeCli([
        {
          exitCode: 1,
          stdout: JSON.stringify({
            success: false,
            error: { code: 'dependency-not-on-env', message: 'Continia Core is not installed on env-1' },
          }),
          stderr: 'Error: dependency not on environment',
        },
      ]);
      const result = await cli.deployApp('env-1', 'export', opts);
      expect(result).toHaveLength(1);
      expect(result[0]?.code).toBe('dependency-not-on-env');
      expect(result[0]?.compiled).toBe(false);
      expect(result[0]?.error).toContain('Continia Core is not installed');
      expect(result[0]?.app).toBe('export');
    });

    it('exit 1 with unparseable stdout throws, keeping BOTH stderr and stdout', async () => {
      const { cli } = makeCli([
        { exitCode: 1, stdout: 'alc crashed hard', stderr: 'Error: Compilation failed' },
      ]);
      const err = await cli.deployApp('env-1', 'export', opts).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ContiniaCliError);
      expect((err as ContiniaCliError).message).toContain('Compilation failed');
      expect((err as ContiniaCliError).message).toContain('alc crashed hard');
    });

    it('exit 0 with an unexpected JSON shape still throws rather than green-washing', async () => {
      const { cli } = makeCli([ok('{"unexpected":true}')]);
      expect(cli.deployApp('env-1', 'export', opts)).rejects.toThrow(ContiniaCliError);
    });
  });

  describe('runTests', () => {
    const redRun = JSON.stringify({
      status: 'completed',
      passed: false,
      summary: { total: 3, passed: 2, failed: 1, skipped: 0, codeunitName: 'CDO Tests' },
      tests: [
        { name: 'A', result: 'Pass' },
        { name: 'B', result: 'Pass' },
        { name: 'C', result: 'Fail', errorMessage: 'boom', stackTrace: 'Codeunit 70001 line 5' },
      ],
    });

    it('refuses to guess pass/fail when summary is missing (no silent green)', async () => {
      const { cli } = makeCli([ok('{"status":"completed","tests":[]}')]);
      await expect(cli.runTests('env-1', 148001, opts)).rejects.toThrow(
        /unexpected test-result shape/,
      );
    });

    it('refuses to guess pass/fail when summary.failed is missing', async () => {
      // A renamed counter field must be a hard error, not a default-0 pass.
      const { cli } = makeCli([
        ok('{"status":"completed","summary":{"total":2,"passed":1,"failures":1},"tests":[]}'),
      ]);
      await expect(cli.runTests('env-1', 148001, opts)).rejects.toThrow(
        /unexpected test-result shape/,
      );
    });

    it('refuses to guess when the tests array is missing', async () => {
      const { cli } = makeCli([
        ok('{"status":"completed","summary":{"total":1,"passed":0,"failed":1,"skipped":0}}'),
      ]);
      await expect(cli.runTests('env-1', 148001, opts)).rejects.toThrow(
        /unexpected test-result shape/,
      );
    });

    it('parses valid JSON even when the CLI exits 1 (red tests are results, not errors)', async () => {
      const { cli } = makeCli([{ exitCode: 1, stdout: redRun, stderr: '' }]);
      const run = await cli.runTests('env-1', 148001, opts);
      expect(run.passed).toBe(false);
      expect(run.summary.failed).toBe(1);
      expect(run.tests[2]?.errorMessage).toBe('boom');
    });

    it('derives passed from summary.failed, not the CLI passed field', async () => {
      const green = JSON.stringify({
        status: 'completed',
        summary: { total: 2, passed: 2, failed: 0, skipped: 0 },
        tests: [],
      });
      const { cli } = makeCli([ok(green)]);
      const run = await cli.runTests('env-1', 148001, opts);
      expect(run.passed).toBe(true);
    });

    it('includes the codeunit id and default --timeout in argv', async () => {
      const { cli, calls } = makeCli([ok('{"status":"completed","summary":{"total":0,"passed":0,"failed":0,"skipped":0},"tests":[]}')]);
      await cli.runTests('env-1', 148001, opts);
      expect(calls[0]?.argv.slice(1)).toEqual([
        'test', 'run', 'env-1', '148001', '--timeout', String(DEFAULT_TEST_RUN_TIMEOUT_S), '--json',
      ]);
    });

    it('non-JSON stdout on exit 1 is an error (infra failure, not a red run)', async () => {
      const { cli } = makeCli([{ exitCode: 1, stdout: 'connection refused', stderr: '' }]);
      await expect(cli.runTests('env-1', 148001, opts)).rejects.toThrow(ContiniaCliError);
    });
  });

  describe('waitForRunning', () => {
    const envJson = (status: string) => ok(`{"id":"env-1","status":"${status}"}`);

    it('polls until status is Running', async () => {
      const { cli, calls, sleeps } = makeCli([
        envJson('Starting'), envJson('Starting'), envJson('Running'),
      ]);
      const env = await cli.waitForRunning('env-1', { ...opts, pollIntervalMs: 10_000 });
      expect(env.status).toBe('Running');
      expect(calls).toHaveLength(3);
      expect(sleeps).toEqual([10_000, 10_000]);
    });

    it('throws when maxWaitMs elapses before Running', async () => {
      const results = Array.from({ length: 10 }, () => envJson('Starting'));
      const { cli } = makeCli(results);
      await expect(
        cli.waitForRunning('env-1', { ...opts, pollIntervalMs: 10_000, maxWaitMs: 25_000 }),
      ).rejects.toThrow(/did not reach Running/);
    });

    it('throws immediately on a Failed status', async () => {
      const { cli } = makeCli([envJson('Failed')]);
      await expect(cli.waitForRunning('env-1', opts)).rejects.toThrow(/Failed/);
    });

    it('throws immediately on a Deleted status instead of polling to the timeout', async () => {
      // A deleted environment answers `env get` with exit 0 and status
      // "Deleted" — it never errors — so without this the stage polls for the
      // full 10 minutes waiting for a state that can never arrive. A real run
      // burned exactly that on WI 82205.
      const { cli, calls } = makeCli([envJson('Deleted')]);
      await expect(cli.waitForRunning('env-1', opts)).rejects.toThrow(/Deleted/);
      expect(calls).toHaveLength(1);
    });

    it('keeps polling a status it does not recognise rather than failing fast', async () => {
      // Only statuses known to be terminal short-circuit. An unfamiliar one
      // might be transient, and the house rule is that a judgement which
      // cannot be made does not block.
      const { cli, calls } = makeCli([envJson('Provisioning'), envJson('Running')]);
      expect((await cli.waitForRunning('env-1', { ...opts, pollIntervalMs: 10_000 })).status).toBe('Running');
      expect(calls).toHaveLength(2);
    });

    it('throws when the abort signal fires', async () => {
      const ctrl = new AbortController();
      ctrl.abort('timeout');
      const { cli } = makeCli([envJson('Starting')]);
      await expect(
        cli.waitForRunning('env-1', { ...opts, signal: ctrl.signal }),
      ).rejects.toThrow(/abort/i);
    });
  });
});

describe('getEnvironmentUsers', () => {
  it('calls `env users <id> --json` and maps the rows', async () => {
    const { cli, calls } = makeCli([
      ok('[{"username":"Rf","password":"Rf1234!","role":"Admin"}]'),
    ]);
    const users = await cli.getEnvironmentUsers('env-9', opts);
    expect(calls[0]?.argv.slice(-4)).toEqual(['env', 'users', 'env-9', '--json']);
    expect(users).toEqual([{ username: 'Rf', password: 'Rf1234!', isAdmin: true }]);
  });

  it('accepts a { users: [...] } envelope as well as a bare array', async () => {
    const { cli } = makeCli([ok('{"users":[{"userName":"A","password":"p"}]}')]);
    expect((await cli.getEnvironmentUsers('env-9', opts))[0]?.username).toBe('A');
  });

  it('reads the username from whichever field the CLI populated', async () => {
    const { cli } = makeCli([
      ok('[{"name":"ByName"},{"email":"by@mail"},{"userName":"ByUserName"}]'),
    ]);
    const users = await cli.getEnvironmentUsers('env-9', opts);
    expect(users.map((u) => u.username)).toEqual(['ByName', 'by@mail', 'ByUserName']);
  });

  it('detects admin from any of the documented spellings', async () => {
    const { cli } = makeCli([
      ok(
        '[{"username":"a","role":"admin"},{"username":"b","isAdmin":true},' +
          '{"username":"c","admin":true},{"username":"d","permissions":["Admin","Read"]},' +
          '{"username":"e"}]',
      ),
    ]);
    const users = await cli.getEnvironmentUsers('env-9', opts);
    expect(users.map((u) => u.isAdmin)).toEqual([true, true, true, true, false]);
  });

  it('drops rows with no usable username rather than inventing one', async () => {
    const { cli } = makeCli([ok('[{"password":"orphan"},{"username":"ok"}]')]);
    const users = await cli.getEnvironmentUsers('env-9', opts);
    expect(users).toHaveLength(1);
    expect(users[0]?.username).toBe('ok');
  });

  it('returns [] for an unexpected shape — the env block is optional decoration', async () => {
    const { cli } = makeCli([ok('{"unexpected":true}')]);
    expect(await cli.getEnvironmentUsers('env-9', opts)).toEqual([]);
  });

  it('omits password when the CLI did not return one', async () => {
    const { cli } = makeCli([ok('[{"username":"NoPass"}]')]);
    const users = await cli.getEnvironmentUsers('env-9', opts);
    expect(users[0]).toEqual({ username: 'NoPass', isAdmin: false });
    expect('password' in (users[0] as object)).toBe(false);
  });
});

describe('profile queries', () => {
  it('lists BC profile versions from a bare JSON array', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify(['16.0.0.0', '28.1.0.0', '29.0.0.0']),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const versions = await cli.listProfileVersions({ worktreePath: '/wt' });

    expect(versions).toEqual(['16.0.0.0', '28.1.0.0', '29.0.0.0']);
    const [argv] = exec.mock.calls[0] as unknown as [string[]];
    expect(argv.slice(-4)).toEqual(['env', 'profiles', 'versions', '--json']);
  });

  it('lists profiles for one BC version', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify([
        {
          id: 'ff24b00b',
          bcVersion: '29.0.0.0',
          buildVersion: '29.0.54011.54239',
          localization: 'base',
          description: 'BASE Business Central 29.0',
          platform: 'sandbox',
          isEnabled: true,
        },
      ]),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const profiles = await cli.listProfiles('29.0.0.0', { worktreePath: '/wt' });

    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.id).toBe('ff24b00b');
    expect(profiles[0]?.localization).toBe('base');
    expect(profiles[0]?.isEnabled).toBe(true);
    // `run()` builds argv as [resolvedExe, ...args], so the flags are the tail.
    const [argv] = exec.mock.calls[0] as unknown as [string[]];
    expect(argv.slice(-6)).toEqual(['env', 'profiles', 'list', '--bc-version', '29.0.0.0', '--json']);
  });

  it('tolerates an object wrapper instead of a bare array', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ versions: ['29.0.0.0'] }),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    expect(await cli.listProfileVersions({ worktreePath: '/wt' })).toEqual(['29.0.0.0']);
  });

  it('surfaces bcVersion from env get', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: 'env-1', status: 'Running', bcVersion: '28.1.0.0' }),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const env = await cli.getEnvironment('env-1', { worktreePath: '/wt' });

    expect(env.bcVersion).toBe('28.1.0.0');
  });

  // `.optional()` accepts a MISSING key but rejects an explicit null, and a
  // .NET CLI serializing a nullable property emits null by default. One such
  // field would otherwise throw a bare ZodError out of EVERY environment call
  // in the pipeline — including build-and-test's, which never asked about
  // versions — and a ZodError is not a ContiniaCliError, so env-provision's
  // recover-by-recreating catch would rethrow it as a hard stage failure.
  it('tolerates a null bcVersion from env get', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: 'env-1', status: 'Running', url: null, name: null, bcVersion: null }),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const env = await cli.getEnvironment('env-1', { worktreePath: '/wt' });

    expect(env.bcVersion).toBeUndefined();
    expect(env.url).toBeUndefined();
    expect(env.status).toBe('Running');
  });

  it('tolerates null profile fields and keeps rows that are merely incomplete', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify([
        { id: 'prof-null', bcVersion: null, localization: null, description: null, isEnabled: null },
        { id: 'prof-ok', bcVersion: '29.0.0.0', localization: 'base', isEnabled: true },
      ]),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const profiles = await cli.listProfiles('29.0.0.0', { worktreePath: '/wt' });

    // One malformed row out of 18 must not take the whole catalogue down: the
    // row survives with undefined fields and env-provision's candidate filter
    // is what rejects it.
    expect(profiles).toHaveLength(2);
    expect(profiles[0]?.bcVersion).toBeUndefined();
    expect(profiles[1]?.id).toBe('prof-ok');
  });

  it('drops profile rows with no usable id rather than failing the query', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify([
        { bcVersion: '29.0.0.0', localization: 'base' },
        { id: 'prof-ok', bcVersion: '29.0.0.0', localization: 'dk' },
      ]),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const profiles = await cli.listProfiles('29.0.0.0', { worktreePath: '/wt' });

    expect(profiles.map((p) => p.id)).toEqual(['prof-ok']);
  });

  // Every other failure in this file arrives as a ContiniaCliError carrying
  // the argv; a bare ZodError would reach an operator-facing work-item comment
  // with no command, no stdout and no mention of `continia`.
  it('wraps a profiles-list shape mismatch as a ContiniaCliError naming the args', async () => {
    // A bare string, not an object: `{ profiles: [...] }` has `.default([])`,
    // so an object with no `profiles` key legitimately parses as "no rows".
    const exec = mock(async () => ({ exitCode: 0, stdout: JSON.stringify('not a profile list'), stderr: '' }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const err = await cli.listProfiles('29.0.0.0', { worktreePath: '/wt' }).catch((e) => e);

    expect(err).toBeInstanceOf(ContiniaCliError);
    expect((err as ContiniaCliError).message).toMatch(/env profiles list --bc-version 29\.0\.0\.0/);
  });

  it('wraps a profile-versions shape mismatch as a ContiniaCliError naming the args', async () => {
    const exec = mock(async () => ({ exitCode: 0, stdout: JSON.stringify([1, 2, 3]), stderr: '' }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const err = await cli.listProfileVersions({ worktreePath: '/wt' }).catch((e) => e);

    expect(err).toBeInstanceOf(ContiniaCliError);
    expect((err as ContiniaCliError).message).toMatch(/env profiles versions --json/);
  });

  it('wraps an env-get shape mismatch as a ContiniaCliError, so env-provision can recover', async () => {
    const exec = mock(async () => ({ exitCode: 0, stdout: JSON.stringify({ id: 'env-1', status: 7 }), stderr: '' }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const err = await cli.getEnvironment('env-1', { worktreePath: '/wt' }).catch((e) => e);

    expect(err).toBeInstanceOf(ContiniaCliError);
    expect((err as ContiniaCliError).message).toMatch(/env get env-1/);
  });
});

describe('pickAdminUser', () => {
  it('prefers an admin', () => {
    expect(
      pickAdminUser([
        { username: 'plain', isAdmin: false },
        { username: 'boss', isAdmin: true },
      ])?.username,
    ).toBe('boss');
  });

  it('falls back to the first user when no admin is identifiable', () => {
    expect(
      pickAdminUser([
        { username: 'first', isAdmin: false },
        { username: 'second', isAdmin: false },
      ])?.username,
    ).toBe('first');
  });

  it('returns undefined for an empty list', () => {
    expect(pickAdminUser([])).toBeUndefined();
  });
});

describe('environment description', () => {
  it('surfaces the description env get reports, which carries the wi-<id> name', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        id: 'env-1', status: 'Stopped', bcVersion: '28.1.0.0',
        description: 'wi-82205-telemetry-log-reconciliation-vo',
      }),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    const env = await cli.getEnvironment('env-1', { worktreePath: '/wt' });

    expect(env.description).toBe('wi-82205-telemetry-log-reconciliation-vo');
  });

  it('tolerates a null description', async () => {
    const exec = mock(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ id: 'env-1', status: 'Running', description: null }),
      stderr: '',
    }));
    const cli = createContiniaCli({ config: baseConfig, exec: exec as unknown as ExecFn });

    expect((await cli.getEnvironment('env-1', { worktreePath: '/wt' })).description).toBeUndefined();
  });
});

describe('waitForRunning on a stopped environment', () => {
  it('starts it once and keeps polling', async () => {
    const env = (status: string) => ok(JSON.stringify({ id: 'e', name: 'n', status }));
    const { cli, calls } = makeCli([env('Stopped'), ok(''), env('Starting'), env('Running')]);
    const out = await cli.waitForRunning('e', { ...opts, pollIntervalMs: 1 });
    expect(out.status).toBe('Running');
    expect(calls.map((c) => c.argv.slice(1, 3).join(' '))).toEqual(['env get', 'env start', 'env get', 'env get']);
  });
});

describe('transient retry', () => {
  const timeout: ExecResult = {
    exitCode: 1,
    stdout: '',
    stderr: 'Error: Error installing Continia Banking - Import | Request to https://demoportaldev.continiaonline.com/api/v1.0/environments/e/apps.json timed out after 120000ms',
  };
  const symbol503 = JSON.stringify([
    {
      app: 'Permission Sets',
      compiled: false,
      published: false,
      code: 'symbol-fetch-failed',
      error: 'Cannot compile: Microsoft_System 29.0.0.0 (fetch-failed: 503 Service Temporarily Unavailable)',
    },
  ]);
  const deployed = JSON.stringify([{ app: 'Permission Sets', compiled: true, published: true }]);

  it('retries deps install on a timeout and succeeds, with the configured backoff', async () => {
    const retries: string[] = [];
    const { exec, calls } = makeExec([timeout, timeout, ok('{"installed":[],"skipped":[],"symbolsMissing":[]}')]);
    const sleeps: number[] = [];
    const cli = createContiniaCli({
      config: baseConfig,
      exec,
      sleep: async (ms) => { sleeps.push(ms); },
      retryDelaysMs: [1, 2, 3],
      onRetry: (m) => retries.push(m),
    });
    await cli.installDependencies('e', 'banking-w1', opts);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1, 2]);
    expect(retries[0]).toMatch(/deps install banking-w1: transient failure \(attempt 1 of 4\)/);
  });

  it('gives up after the last delay and throws the original error', async () => {
    const { exec, calls } = makeExec([timeout, timeout]);
    const cli = createContiniaCli({ config: baseConfig, exec, sleep: async () => {}, retryDelaysMs: [1] });
    await expect(cli.installDependencies('e', 'banking-w1', opts)).rejects.toThrow(/timed out after 120000ms/);
    expect(calls).toHaveLength(2);
  });

  it('does not retry a non-transient failure', async () => {
    const { exec, calls } = makeExec([{ exitCode: 1, stdout: '', stderr: 'app.json not found' }]);
    const cli = createContiniaCli({ config: baseConfig, exec, sleep: async () => {}, retryDelaysMs: [1, 2] });
    await expect(cli.installDependencies('e', 'x', opts)).rejects.toThrow(/app.json not found/);
    expect(calls).toHaveLength(1);
  });

  it('re-runs a deploy whose only failures are transient symbol fetches', async () => {
    const { exec, calls } = makeExec([{ exitCode: 1, stdout: symbol503, stderr: '' }, ok(deployed)]);
    const cli = createContiniaCli({ config: baseConfig, exec, sleep: async () => {}, retryDelaysMs: [1] });
    const rows = await cli.deployApp('e', 'permission-sets', opts);
    expect(rows[0]?.published).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('returns a compile failure at once — it is a result, not a fault', async () => {
    const compileRed = JSON.stringify([{ app: 'A', compiled: false, published: false, code: 'compile-failed', error: 'AA0139' }]);
    const { exec, calls } = makeExec([{ exitCode: 1, stdout: compileRed, stderr: '' }]);
    const cli = createContiniaCli({ config: baseConfig, exec, sleep: async () => {}, retryDelaysMs: [1] });
    const rows = await cli.deployApp('e', 'a', opts);
    expect(rows[0]?.code).toBe('compile-failed');
    expect(calls).toHaveLength(1);
  });

  it('returns the last transient deploy result when retries run out', async () => {
    const { exec } = makeExec([{ exitCode: 1, stdout: symbol503, stderr: '' }, { exitCode: 1, stdout: symbol503, stderr: '' }]);
    const cli = createContiniaCli({ config: baseConfig, exec, sleep: async () => {}, retryDelaysMs: [1] });
    const rows = await cli.deployApp('e', 'permission-sets', opts);
    expect(rows[0]?.code).toBe('symbol-fetch-failed');
  });

  it('stops retrying once the signal is aborted', async () => {
    const ctrl = new AbortController();
    const { exec, calls } = makeExec([timeout, ok('{}')]);
    const cli = createContiniaCli({
      config: baseConfig,
      exec,
      sleep: async () => {},
      retryDelaysMs: [1, 2],
    });
    ctrl.abort();
    await expect(cli.installDependencies('e', 'x', { ...opts, signal: ctrl.signal })).rejects.toThrow(/timed out/);
    expect(calls).toHaveLength(1);
  });
});
