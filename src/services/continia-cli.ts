import { isAbsolute, resolve } from 'path';
import { z } from 'zod';
import type { AppConfig, DeployAppResult, TestCaseResult } from '../types/index.ts';

/**
 * Env-var name the spawned Continia CLI reads its DemoPortal token from.
 * Confirmed against ADONewDirectCombuilder: headless runs authenticate from
 * CONTINIA_API_TOKEN in the process environment (the interactive CLI falls
 * back to the VS Code setting `environment-explorer.api-token`).
 */
export const CONTINIA_TOKEN_ENV_VAR = 'CONTINIA_API_TOKEN';

/**
 * Env-var that picks the CLI's auth method. It outranks a token in the CLI's
 * own precedence, so setting it is equivalent to `--auth-method` on every call
 * and also reaches the CLI calls agent sessions make through skills.
 */
export const CONTINIA_AUTH_METHOD_ENV_VAR = 'CONTINIA_AUTH_METHOD';

/**
 * The environment for anything that may run the Continia CLI: the CLI itself,
 * and every agent session (skills such as continia-deploy call it). In
 * azure-ad mode the token is removed, so a leftover token in the operator's
 * environment never reaches a call.
 */
export function continiaProcessEnv(
  config: Pick<AppConfig, 'continiaApiToken' | 'continiaAuthMethod'>,
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...base,
    [CONTINIA_AUTH_METHOD_ENV_VAR]: config.continiaAuthMethod,
  };
  if (config.continiaAuthMethod === 'api-token') env[CONTINIA_TOKEN_ENV_VAR] = config.continiaApiToken;
  else delete env[CONTINIA_TOKEN_ENV_VAR];
  return env;
}

/**
 * Matches CLI output for a rejected credential. A bare `401` is not enough:
 * alc diagnostics carry line numbers, and `(401,5)` is not an auth failure.
 */
export const AUTH_FAILURE = /\bunauthori[sz]ed\b|\b(?:HTTP|status(?:\s+code)?)\s*:?\s*401\b/i;

/** Names the credential to renew, so a 401 does not read as a code fault. */
export function authFailureHint(method: AppConfig['continiaAuthMethod']): string {
  return method === 'azure-ad'
    ? 'Continia CLI rejected the Azure AD sign-in. Run `continia auth login` in the container as the claude user, then check `continia auth status`.'
    : 'Continia CLI rejected the API token. Renew CONTINIA_API_TOKEN, or switch to CONTINIA_AUTH_METHOD=azure-ad.';
}

/** Per-`test run` --timeout (seconds). The stage wall-clock is the real backstop. */
export const DEFAULT_TEST_RUN_TIMEOUT_S = 600;

/**
 * Continia Core Internal Activation App. Must be installed on a fresh
 * environment before agents can interact with it. `deps install-by-id` is
 * idempotent server-side (skips when already installed) and pulls a prebuilt
 * .app matching the env's BC version — no local compile.
 */
export const ACTIVATION_APP_ID = 'c3755ece-dab0-4d16-987d-040661f18522';

/**
 * Statuses an environment never leaves, so waiting on one only burns wall clock.
 *
 * This needs to be checked explicitly because a deleted environment is not an
 * error: `env get` answers for it with exit 0 and `"status": "Deleted"`, so
 * nothing throws and nothing else notices. A real run spent the full 10-minute
 * `waitForRunning` budget on exactly that.
 *
 * Deliberately a short list of what is KNOWN terminal rather than an allow-list
 * of what is known transient: an unfamiliar status keeps polling, because a
 * judgement that cannot be made must not block a run. Add to it only on evidence.
 * Observed live: Running, Stopped, Draft, Starting, Creating, Failed, Deleted.
 */
export const TERMINAL_ENV_STATUSES: ReadonlySet<string> = new Set(['Failed', 'Deleted']);

/** Counts from a `deps install` round. Catalogue misses land in `skipped`
 * with exit 0 — invisible unless surfaced; symbol gaps become compile errors. */
export interface DepsInstallInfo {
  skippedCount: number;
  symbolsMissingCount: number;
}

export class ContiniaCliError extends Error {
  override readonly name = 'ContiniaCliError';
  constructor(
    message: string,
    public readonly command: string[],
    public readonly exitCode: number,
    public readonly stdout: string,
    public readonly stderr: string,
  ) {
    super(message);
  }
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (
  argv: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; signal?: AbortSignal },
) => Promise<ExecResult>;

export interface EnvironmentInfo {
  id: string;
  name?: string;
  status: string;
  url?: string;
  /** BC version the environment runs, as reported by `env get`. */
  bcVersion?: string;
  /**
   * The environment's creation name, as `env get` reports it. Environments this
   * pipeline created are named `wi-<id>-<slug>`, so this is the ownership marker
   * the reuse path checks before touching an environment it did not make.
   */
  description?: string;
}

/** One row of `continia env profiles list --bc-version <v> --json`. */
export interface EnvProfile {
  id: string;
  /**
   * Optional on purpose: a row that omits it is malformed, not fatal, and must
   * not take the other 17 localizations down with it. Callers that care (see
   * `env-provision`'s candidate filter) reject the row themselves.
   */
  bcVersion?: string;
  /** Country/region code — "base", "dk", "nl", ... A BC version publishes ~18 of these. */
  localization?: string;
  description?: string;
  buildVersion?: string;
  isEnabled?: boolean;
}

/**
 * One environment login returned by `continia env users --json`.
 *
 * These are short-lived DemoPortal sandbox credentials, shared knowledge on the
 * team — the PR description is where reviewers expect them (see the
 * `fw-create-pr` skill). They are still kept out of git history, the pipeline
 * state file, and every log line: fetched at PR-creation time and used once.
 */
export interface EnvironmentUser {
  username: string;
  password?: string;
  isAdmin: boolean;
}

export interface TestRunResult {
  status: string;
  passed: boolean;
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    durationSeconds?: number;
    codeunitName?: string;
  };
  tests: TestCaseResult[];
}

export interface ContiniaCallOpts {
  /** Per-WI worktree; relative continiaCliPath and app paths resolve against it. */
  worktreePath: string;
  signal?: AbortSignal;
}

export interface ContiniaCli {
  createEnvironment(name: string, profileId: string, opts: ContiniaCallOpts): Promise<EnvironmentInfo>;
  /** Available BC versions for environment creation. Account-level — works before any env exists. */
  listProfileVersions(opts: ContiniaCallOpts): Promise<string[]>;
  /** Profiles published for one BC version, one per localization. */
  listProfiles(bcVersion: string, opts: ContiniaCallOpts): Promise<EnvProfile[]>;
  startEnvironment(envId: string, opts: ContiniaCallOpts): Promise<void>;
  /** `continia env delete <id>`. Used by the experiment harness and by the closed-PR sweep (`env-cleanup.ts`). */
  deleteEnvironment(envId: string, opts: ContiniaCallOpts): Promise<void>;
  getEnvironment(envId: string, opts: ContiniaCallOpts): Promise<EnvironmentInfo>;
  waitForRunning(
    envId: string,
    opts: ContiniaCallOpts & { pollIntervalMs?: number; maxWaitMs?: number },
  ): Promise<EnvironmentInfo>;
  installDependencies(envId: string, appPathRel: string, opts: ContiniaCallOpts): Promise<DepsInstallInfo>;
  /**
   * `deps install --dry-run`: the names of the dependencies a real install
   * would fetch from the catalogue. Installs nothing.
   */
  previewDependencies(envId: string, appPathRel: string, opts: ContiniaCallOpts): Promise<string[]>;
  /**
   * `appVersion` is the minimum build to install (`--app-version`). Without it
   * the CLI takes the highest build of the ENVIRONMENT's major, which is too
   * old whenever the code depends on a newer Continia major than its BC version.
   */
  installAppById(envId: string, appId: string, opts: ContiniaCallOpts & { appVersion?: string }): Promise<void>;
  downloadSymbols(envId: string, appPathRel: string, opts: ContiniaCallOpts): Promise<void>;
  deployApp(envId: string, appPathRel: string, opts: ContiniaCallOpts): Promise<DeployAppResult[]>;
  runTests(
    envId: string,
    codeunitId: number,
    opts: ContiniaCallOpts & { timeoutSeconds?: number },
  ): Promise<TestRunResult>;
  /** Logins for an environment. Works regardless of environment status. */
  getEnvironmentUsers(envId: string, opts: ContiniaCallOpts): Promise<EnvironmentUser[]>;
}

export interface ContiniaCliDeps {
  config: AppConfig;
  /** Test override; default wraps Bun.spawn. */
  exec?: ExecFn;
  /** Test override for waitForRunning's poll delay and the transient-retry backoff. */
  sleep?: (ms: number) => Promise<void>;
  /** Backoff between retries of a transiently failed call. Default TRANSIENT_RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
  /** Receives one line per retry, so a slow stage is explained in the log. */
  onRetry?: (message: string) => void;
}

/**
 * DemoPortal faults that say nothing about the call or the code: an HTTP
 * timeout inside the CLI, a 5xx from the gateway, a dropped socket. Seen on
 * 2026-10-02 against freshly booted and just-woken environments — `apps.json`
 * timing out after 120000ms during `deps install`, and every symbol fetch
 * answering `503 Service Temporarily Unavailable` — while the same calls
 * against an environment that had been up ten minutes succeeded.
 */
export const TRANSIENT_CLI_ERROR =
  /timed out|50[234]|Service (Temporarily )?Unavailable|Bad Gateway|Gateway Time-?out|ECONNRESET|ETIMEDOUT|socket hang up/i;

/**
 * A deploy row refused because `--unpublish-dependents` tried to uninstall a
 * dependent that is published but not installed. Nothing was compiled or
 * published, so the deploy is safe to repeat without the sweep.
 */
export function isSweepNotInstalled(row: DeployAppResult): boolean {
  return row.code === 'unpublish-sweep-failed' && /is not installed/i.test(String(row.error ?? ''));
}

/**
 * BC's refusal to publish over a higher installed version. The CLI reports it
 * as `higher-version-installed` when it detects the conflict up front, but when
 * BC itself refuses at publish time — despite `--allow-downgrade`, seen on
 * WI 85247 with Permission Sets 29.1.0.0 brought in by the localization deps
 * install — the row arrives as `publish-failed`, which reads as coder-fixable.
 */
export const DOWNGRADE_REFUSED_ERROR = /a newer version \S+ was already installed/i;

/**
 * Re-codes a `publish-failed` row that is really a version conflict as
 * `higher-version-installed`, so every consumer branching on `code` treats it
 * as the environment problem it is. No AL edit raises an installed version,
 * so leaving it `publish-failed` sends the fix loop after a cause it cannot
 * reach and reports the WI as a compile/publish failure of innocent code.
 */
export function normalizeDowngradeRefusal(row: DeployAppResult): DeployAppResult {
  if (row.code !== 'publish-failed' || !DOWNGRADE_REFUSED_ERROR.test(String(row.error ?? ''))) return row;
  return { ...row, code: 'higher-version-installed' };
}

/** Backoff for transient retries: long enough for a waking environment to start serving. */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000];

// Lenient schemas: unknown CLI fields must never break us — the exact JSON
// field names are confirmed against the real exe on the first smoke run.
//
// `.nullish()`, never `.optional()`: `.optional()` accepts a MISSING key but
// REJECTS an explicit `null`, and a .NET CLI serializing a nullable property
// emits `null` by default. One `"bcVersion": null` from `env get` would
// otherwise throw on every environment call in the pipeline, including the
// ones in build-and-test that never asked about versions at all.
const environmentInfoSchema = z
  .object({
    id: z.string().nullish(),
    envId: z.string().nullish(),
    environmentId: z.string().nullish(),
    name: z.string().nullish(),
    status: z.string().nullish(),
    url: z.string().nullish(),
    webUrl: z.string().nullish(),
    bcVersion: z.string().nullish(),
    // `env get` reports the creation name here — the real payload has no
    // `name` field at all. For an environment this pipeline created that is
    // `wi-<id>-<slug>`, which is how the reuse path proves the environment is
    // this work item's own rather than a colleague's.
    description: z.string().nullish(),
  })
  .passthrough();

/**
 * Deliberately permissive: the CLI's exact field names for users are not pinned
 * anywhere, so match every spelling the `fw-start` skill tells operators to try
 * rather than throwing on an unexpected shape.
 */
const environmentUserSchema = z
  .object({
    username: z.string().optional(),
    userName: z.string().optional(),
    name: z.string().optional(),
    email: z.string().optional(),
    password: z.string().optional(),
    role: z.string().optional(),
    isAdmin: z.boolean().optional(),
    admin: z.boolean().optional(),
    permissions: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .passthrough();

const environmentUsersSchema = z.union([
  z.array(environmentUserSchema),
  z.object({ users: z.array(environmentUserSchema).default([]) }).passthrough(),
]);

const profileVersionsSchema = z.union([
  z.array(z.string()),
  z.object({ versions: z.array(z.string()).default([]) }).passthrough(),
]);

// Every field nullish, `id` included: this schema is applied to the WHOLE
// 18-row array in one parse, so a required field turns one malformed row into
// a total provisioning failure. Rows with no usable `id` are dropped when
// mapping; rows with no `bcVersion` are rejected by env-provision's own
// candidate filter, which is the code that actually cares.
const envProfileSchema = z
  .object({
    id: z.string().nullish(),
    bcVersion: z.string().nullish(),
    localization: z.string().nullish(),
    description: z.string().nullish(),
    buildVersion: z.string().nullish(),
    isEnabled: z.boolean().nullish(),
  })
  .passthrough();

const profilesListSchema = z.union([
  z.array(envProfileSchema),
  z.object({ profiles: z.array(envProfileSchema).default([]) }).passthrough(),
]);

const depsInstallSchema = z
  .object({
    skipped: z.array(z.unknown()).default([]),
    symbolsMissing: z.array(z.unknown()).default([]),
    // Names, as the dry run prints them. Lenient like the rest: a row that is
    // not a string is dropped by the caller rather than failing the parse.
    wouldInstall: z.array(z.unknown()).nullish(),
  })
  .passthrough();

const deployResultSchema = z.array(
  z
    .object({
      app: z.string().default('(unknown app)'),
      compiled: z.boolean().default(false),
      published: z.boolean().default(false),
      error: z.string().optional(),
      // Present on every failed row and the field to branch on — `error` is
      // free prose (alc's full output on a compile failure) and must never be
      // regexed. See `.claude/skills/continia-deploy` "Result Interpretation".
      code: z.string().optional(),
    })
    .passthrough(),
);

/**
 * A deploy run that never reached the per-app loop emits one object instead of
 * the per-app array. Same JSON, same exit code — different shape.
 */
const deployRunErrorSchema = z
  .object({
    success: z.literal(false),
    error: z
      .object({ code: z.string().optional(), message: z.string().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

// `summary` and `tests` are REQUIRED, with required counters: lenient defaults
// here green-wash a red run (a renamed `summary.failed` would default to 0 and
// make `passed` come out true). Unknown EXTRA fields still pass through.
const testRunSchema = z
  .object({
    status: z.string().default('unknown'),
    summary: z
      .object({
        total: z.number(),
        passed: z.number(),
        failed: z.number(),
        skipped: z.number().default(0),
        durationSeconds: z.number().optional(),
        codeunitName: z.string().optional(),
      })
      .passthrough(),
    tests: z.array(
      z
        .object({
          name: z.string().default('(unnamed test)'),
          fullName: z.string().optional(),
          result: z.string().default('unknown'),
          durationSeconds: z.number().optional(),
          errorMessage: z.string().optional(),
          stackTrace: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

async function defaultExec(
  argv: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; signal?: AbortSignal },
): Promise<ExecResult> {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const onAbort = () => proc.kill();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createContiniaCli(deps: ContiniaCliDeps): ContiniaCli {
  const exec = deps.exec ?? defaultExec;
  const sleep = deps.sleep ?? defaultSleep;
  const retryDelaysMs = deps.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
  const { config } = deps;

  /**
   * Retry a call whose failure matched `TRANSIENT_CLI_ERROR`. Only wrapped
   * around calls that are safe to repeat — reads, `deps install`/`download`
   * (idempotent by design) and a deploy that never got past symbol fetch.
   * Never around `env create` (a retry would make a second environment) or
   * `test run` (a timed-out test job may still be running on the env).
   */
  async function withTransientRetry<T>(
    what: string,
    opts: ContiniaCallOpts,
    call: () => Promise<T>,
    isTransientResult?: (value: T) => string | undefined,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let reason: string | undefined;
      let value: T | undefined;
      let error: unknown;
      try {
        value = await call();
        reason = isTransientResult?.(value);
        if (reason === undefined) return value;
      } catch (err) {
        if (!(err instanceof ContiniaCliError) || !TRANSIENT_CLI_ERROR.test(err.message)) throw err;
        error = err;
        reason = err.message;
      }
      const delay = retryDelaysMs[attempt];
      if (delay === undefined || opts.signal?.aborted) {
        if (error !== undefined) throw error;
        return value as T;
      }
      deps.onRetry?.(
        `continia ${what}: transient failure (attempt ${attempt + 1} of ${retryDelaysMs.length + 1}), retrying in ${Math.round(delay / 1000)}s :: ${reason.slice(0, 300)}`,
      );
      await sleep(delay);
    }
  }

  function resolveExe(worktreePath: string): string {
    return isAbsolute(config.continiaCliPath)
      ? config.continiaCliPath
      : resolve(worktreePath, config.continiaCliPath);
  }

  async function run(
    args: string[],
    opts: ContiniaCallOpts,
    cwd?: string,
  ): Promise<ExecResult & { argv: string[] }> {
    const argv = [resolveExe(opts.worktreePath), ...args];
    try {
      const result = await exec(argv, {
        cwd: cwd ?? opts.worktreePath,
        env: continiaProcessEnv(config),
        signal: opts.signal,
      });
      return { ...result, argv };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ContiniaCliError(
        `continia ${args.join(' ')} failed (spawn error): ${message}`,
        argv,
        -1,
        '',
        '',
      );
    }
  }

  function assertZeroExit(args: string[], result: ExecResult & { argv: string[] }): void {
    if (result.exitCode !== 0) {
      // Both streams, never `stderr || stdout`: under --json the CLI puts the
      // one-line summary on stderr and the diagnostics (alc output, the failure
      // `code`) on stdout, so picking one drops the half that says why.
      const detail = [result.stderr.trim(), result.stdout.trim()]
        .filter((s) => s.length > 0)
        .join('\n')
        .slice(0, 4000);
      const hint = AUTH_FAILURE.test(detail) ? `\n${authFailureHint(config.continiaAuthMethod)}` : '';
      throw new ContiniaCliError(
        `continia ${args.join(' ')} failed (exit ${result.exitCode}): ${detail}${hint}`,
        result.argv,
        result.exitCode,
        result.stdout,
        result.stderr,
      );
    }
  }

  function parseJson(args: string[], result: ExecResult & { argv: string[] }): unknown {
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new ContiniaCliError(
        `continia ${args.join(' ')} returned invalid JSON: ${result.stdout.slice(0, 500)}`,
        result.argv,
        result.exitCode,
        result.stdout,
        result.stderr,
      );
    }
  }

  /**
   * Zod-validate a parsed payload, rethrowing a shape mismatch as a
   * ContiniaCliError naming the argv. A bare ZodError here reaches an
   * operator-facing work-item comment with no command, no stdout and no
   * mention of `continia` — and, because it is not a ContiniaCliError, it
   * escapes the recover-by-recreating catch in env-provision.
   */
  function parseShape<S extends z.ZodType>(
    args: string[],
    schema: S,
    raw: unknown,
    result: ExecResult & { argv: string[] },
  ): z.infer<S> {
    const shape = schema.safeParse(raw);
    if (shape.success) return shape.data;
    const issues = shape.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new ContiniaCliError(
      `continia ${args.join(' ')} returned an unexpected shape (${issues}): ${result.stdout.slice(0, 500)}`,
      result.argv,
      result.exitCode,
      result.stdout,
      result.stderr,
    );
  }

  function toEnvironmentInfo(args: string[], raw: unknown, result: ExecResult & { argv: string[] }): EnvironmentInfo {
    const parsed = parseShape(args, environmentInfoSchema, raw ?? {}, result);
    const id = parsed.id ?? parsed.envId ?? parsed.environmentId;
    if (!id) {
      throw new ContiniaCliError(
        `continia ${args.join(' ')} returned no environment id: ${result.stdout.slice(0, 500)}`,
        result.argv,
        result.exitCode,
        result.stdout,
        result.stderr,
      );
    }
    return {
      id,
      name: parsed.name ?? undefined,
      status: parsed.status ?? 'unknown',
      url: parsed.url ?? parsed.webUrl ?? undefined,
      bcVersion: parsed.bcVersion ?? undefined,
      description: parsed.description ?? undefined,
    };
  }

  async function runJson(args: string[], opts: ContiniaCallOpts, cwd?: string): Promise<unknown> {
    const result = await run(args, opts, cwd);
    assertZeroExit(args, result);
    return parseJson(args, result);
  }

  /** runJson + parseShape: every shape failure arrives as a ContiniaCliError. */
  async function runParsed<S extends z.ZodType>(
    args: string[],
    schema: S,
    opts: ContiniaCallOpts,
  ): Promise<z.infer<S>> {
    const result = await run(args, opts);
    assertZeroExit(args, result);
    return parseShape(args, schema, parseJson(args, result), result);
  }

  return {
    async createEnvironment(name, profileId, opts) {
      const args = ['env', 'create', '--name', name, '--profile', profileId, '--json'];
      const result = await run(args, opts);
      assertZeroExit(args, result);
      return toEnvironmentInfo(args, parseJson(args, result), result);
    },

    async listProfileVersions(opts) {
      const args = ['env', 'profiles', 'versions', '--json'];
      const parsed = await runParsed(args, profileVersionsSchema, opts);
      return Array.isArray(parsed) ? parsed : parsed.versions;
    },

    async listProfiles(bcVersion, opts) {
      const args = ['env', 'profiles', 'list', '--bc-version', bcVersion, '--json'];
      const parsed = await runParsed(args, profilesListSchema, opts);
      const rows = Array.isArray(parsed) ? parsed : parsed.profiles;
      return rows
        .filter((p): p is typeof p & { id: string } => typeof p.id === 'string' && p.id !== '')
        .map((p) => ({
          id: p.id,
          bcVersion: p.bcVersion ?? undefined,
          localization: p.localization ?? undefined,
          description: p.description ?? undefined,
          buildVersion: p.buildVersion ?? undefined,
          isEnabled: p.isEnabled ?? undefined,
        }));
    },

    async startEnvironment(envId, opts) {
      const args = ['env', 'start', envId];
      const result = await run(args, opts);
      assertZeroExit(args, result);
    },

    async deleteEnvironment(envId, opts) {
      const args = ['env', 'delete', envId];
      const result = await run(args, opts);
      assertZeroExit(args, result);
    },

    async getEnvironment(envId, opts) {
      const args = ['env', 'get', envId, '--json'];
      return withTransientRetry(`env get ${envId}`, opts, async () => {
        const result = await run(args, opts);
        assertZeroExit(args, result);
        return toEnvironmentInfo(args, parseJson(args, result), result);
      });
    },

    async waitForRunning(envId, opts) {
      const pollIntervalMs = opts.pollIntervalMs ?? 10_000;
      const maxWaitMs = opts.maxWaitMs ?? 600_000;
      let waitedMs = 0;
      let startRequested = false;
      // First check is immediate; the poll delay accrues between checks.
      for (;;) {
        if (opts.signal?.aborted) {
          throw new ContiniaCliError(
            `continia env get ${envId} aborted while waiting for Running`,
            [],
            -1,
            '',
            '',
          );
        }
        const env = await this.getEnvironment(envId, opts);
        if (env.status === 'Running') return env;
        // DemoPortal auto-stops an idle environment, and a long stage (a
        // 100-turn test-author, or a machine that slept) is idle time. Polling
        // a Stopped environment waits out the whole budget for nothing, so ask
        // for a start once and keep polling.
        if (env.status === 'Stopped' && !startRequested) {
          startRequested = true;
          await this.startEnvironment(envId, opts);
        }
        if (TERMINAL_ENV_STATUSES.has(env.status)) {
          throw new ContiniaCliError(
            `environment ${envId} is in terminal status ${env.status} and will never reach Running`,
            [],
            -1,
            '',
            '',
          );
        }
        if (waitedMs >= maxWaitMs) {
          throw new ContiniaCliError(
            `environment ${envId} did not reach Running within ${maxWaitMs}ms (last status: ${env.status})`,
            [],
            -1,
            '',
            '',
          );
        }
        await sleep(pollIntervalMs);
        waitedMs += pollIntervalMs;
      }
    },

    async installDependencies(envId, appPathRel, opts) {
      const raw = await withTransientRetry(`deps install ${appPathRel}`, opts, () =>
        runJson(['deps', 'install', envId, appPathRel, '--json'], opts),
      );
      const parsed = depsInstallSchema.parse(raw ?? {});
      return {
        skippedCount: parsed.skipped.length,
        symbolsMissingCount: parsed.symbolsMissing.length,
      };
    },

    async previewDependencies(envId, appPathRel, opts) {
      const raw = await withTransientRetry(`deps install --dry-run ${appPathRel}`, opts, () =>
        runJson(['deps', 'install', envId, appPathRel, '--dry-run', '--json'], opts),
      );
      const parsed = depsInstallSchema.parse(raw ?? {});
      return (parsed.wouldInstall ?? []).filter((n): n is string => typeof n === 'string');
    },

    async installAppById(envId, appId, opts) {
      await withTransientRetry(`deps install-by-id ${appId}`, opts, () =>
        runJson(
          ['deps', 'install-by-id', envId, appId, ...(opts.appVersion ? ['--app-version', opts.appVersion] : []), '--json'],
          opts,
        ),
      );
    },

    async downloadSymbols(envId, appPathRel, opts) {
      await withTransientRetry(`deps download ${appPathRel}`, opts, () =>
        runJson(['deps', 'download', envId, appPathRel, '--json'], opts),
      );
    },

    async deployApp(envId, appPathRel, opts) {
      const deployOnce = async (unpublishDependents: boolean): Promise<DeployAppResult[]> => {
        // Invocation contract per the current continia-deploy skill: naming one
        // app path is what scopes the run — deploy discovers siblings but only
        // builds the app named unless --with-deps is passed, which we
        // deliberately never do (it recompiles dependency apps from source —
        // slow, and it fails when their own deps aren't staged). --allow-downgrade
        // lets a branch build (e.g. 29.0.0.0) replace a higher CI baseline, which
        // BC otherwise refuses (conflict: "higher-version-installed").
        //
        // --workspace-root is deliberately NOT passed. Two reasons: the CLI
        // resolves the positional appPath *against* workspace-root rather than
        // against cwd, so the same relative path in both slots is joined onto
        // itself (`permission-sets/permission-sets` -> "No app.json found"); and
        // scoping discovery to a single app hides the sibling apps the
        // unpublished-dependency gate needs to see. The app dir is passed
        // absolute so the invocation does not depend on cwd.
        const appPathAbs = isAbsolute(appPathRel)
          ? appPathRel
          : resolve(opts.worktreePath, appPathRel);
        // --ruleset pins the rules the team builds with (a gitignored
        // `.cli-ruleset.json` copied in by the worktree overlay). It applies to
        // the named app only, which is every app here: each is deployed as its
        // own target.
        const rulesetArgs = config.continiaRuleset
          ? ['--ruleset', isAbsolute(config.continiaRuleset) ? config.continiaRuleset : resolve(opts.worktreePath, config.continiaRuleset)]
          : [];
        const syncArgs = config.continiaSyncMode ? ['--sync-mode', config.continiaSyncMode] : [];
        // Unpublish installed workspace apps that depend on this one before
        // publishing it. The round redeploys them right after (dependency
        // order), so nothing is lost — and BC no longer recompiles a stale
        // test app against a changed signature mid-publish.
        const unpublishArgs = unpublishDependents ? ['--unpublish-dependents'] : [];
        const args = ['deploy', envId, appPathAbs, ...rulesetArgs, ...syncArgs, ...unpublishArgs, '--allow-downgrade', '--json'];

        // The CLI exits 1 when a deploy FAILS but still writes the failure JSON
        // to stdout — the per-app rows carry `code` and alc's full output in
        // `error`, which is the only copy of why the build broke. Parse stdout
        // first (same contract as runTests): a red deploy is a verification
        // result the fix loop can act on, not an infra error. Only fall back to
        // the exit-code error path when there is no usable JSON at all.
        const result = await run(args, opts);
        let raw: unknown;
        try {
          raw = JSON.parse(result.stdout);
        } catch {
          assertZeroExit(args, result);
          throw new ContiniaCliError(
            `continia ${args.join(' ')} returned invalid JSON: ${result.stdout.slice(0, 500)}`,
            result.argv,
            result.exitCode,
            result.stdout,
            result.stderr,
          );
        }

        const rows = deployResultSchema.safeParse(raw);
        if (rows.success) return (rows.data as DeployAppResult[]).map(normalizeDowngradeRefusal);

        // A run that never reached the per-app loop: one object, not an array.
        // Normalize it to a single failed row so callers have one shape to read.
        const runLevel = deployRunErrorSchema.safeParse(raw);
        if (runLevel.success) {
          return [
            {
              app: appPathRel,
              compiled: false,
              published: false,
              error:
                runLevel.data.error?.message ??
                result.stderr.trim() ??
                'deploy failed without a message',
              code: runLevel.data.error?.code,
            },
          ];
        }

        assertZeroExit(args, result);
        throw new ContiniaCliError(
          `continia ${args.join(' ')} returned an unexpected deploy-result shape ` +
            `(refusing to guess pass/fail): ${result.stdout.slice(0, 500)}`,
          result.argv,
          result.exitCode,
          result.stdout,
          result.stderr,
        );
      };

      // A deploy whose only failures are symbol fetches the environment
      // answered with a transient error never compiled or published anything,
      // so repeating it is safe. Any other red row is a real result.
      const deployWithRetry = (unpublishDependents: boolean) =>
        withTransientRetry(`deploy ${appPathRel}`, opts, () => deployOnce(unpublishDependents), (rows) => {
          const failed = rows.filter((r) => !(r.compiled && r.published));
          const transient =
            failed.length > 0 &&
            failed.every(
              (r) => r.code === 'symbol-fetch-failed' && TRANSIENT_CLI_ERROR.test(String(r.error ?? '')),
            );
          return transient ? String(failed[0]?.error ?? 'symbol-fetch-failed') : undefined;
        });

      const unpublishDependents = config.continiaUnpublishDependents !== false;
      const rows = await deployWithRetry(unpublishDependents);
      // The dependent sweep uninstalls every workspace app that depends on this
      // one, and the CLI aborts the whole deploy when one of them is published
      // but not installed (seen on fresh environments: "The extension Continia
      // Approval is not installed"). An uninstalled dependent cannot be
      // recompiled mid-publish, so the sweep had nothing to protect against —
      // deploy again without it.
      if (unpublishDependents && rows.some(isSweepNotInstalled)) {
        deps.onRetry?.(
          `continia deploy ${appPathRel}: dependent sweep failed on an app that is not installed — redeploying without --unpublish-dependents`,
        );
        return deployWithRetry(false);
      }
      return rows;
    },

    async runTests(envId, codeunitId, opts) {
      const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_TEST_RUN_TIMEOUT_S;
      const args = [
        'test', 'run', envId, String(codeunitId),
        '--timeout', String(timeoutSeconds), '--json',
      ];
      const result = await run(args, opts);
      // The CLI exits 1 when tests FAIL — a red run is a valid result, not an
      // infra error. Try to parse stdout first; only fall back to the exit-code
      // error path when there is no parseable JSON.
      let raw: unknown;
      try {
        raw = JSON.parse(result.stdout);
      } catch {
        assertZeroExit(args, result);
        throw new ContiniaCliError(
          `continia ${args.join(' ')} returned invalid JSON: ${result.stdout.slice(0, 500)}`,
          result.argv,
          result.exitCode,
          result.stdout,
          result.stderr,
        );
      }
      const shape = testRunSchema.safeParse(raw);
      if (!shape.success) {
        throw new ContiniaCliError(
          `continia ${args.join(' ')} returned an unexpected test-result shape ` +
            `(refusing to guess pass/fail): missing/invalid ${shape.error.issues
              .map((i) => i.path.join('.'))
              .join(', ')}`,
          result.argv,
          result.exitCode,
          result.stdout,
          result.stderr,
        );
      }
      const parsed = shape.data;
      return {
        status: parsed.status,
        // Derived, not trusted from the CLI: green means zero failures.
        passed: parsed.summary.failed === 0,
        summary: parsed.summary,
        tests: parsed.tests,
      };
    },

    async getEnvironmentUsers(envId, opts) {
      const args = ['env', 'users', envId, '--json'];
      const raw = await runJson(args, opts);
      const shape = environmentUsersSchema.safeParse(raw ?? []);
      // Never throw: the env block is optional decoration on a PR that already
      // exists. An unexpected shape degrades to "no credentials", not a failure.
      if (!shape.success) return [];
      const rows = Array.isArray(shape.data) ? shape.data : shape.data.users;

      return rows
        .map((u) => {
          const username = u.username ?? u.userName ?? u.name ?? u.email;
          if (!username) return undefined;
          const perms = Array.isArray(u.permissions)
            ? u.permissions.join(',')
            : (u.permissions ?? '');
          const isAdmin =
            u.isAdmin === true ||
            u.admin === true ||
            (u.role ?? '').toLowerCase() === 'admin' ||
            perms.toLowerCase().includes('admin');
          const out: EnvironmentUser = { username, isAdmin };
          if (u.password !== undefined) out.password = u.password;
          return out;
        })
        .filter((u): u is EnvironmentUser => u !== undefined);
    },
  };
}

/**
 * Pick the login to publish in a PR description: an admin if one is
 * identifiable, otherwise the first user (matching the `fw-start` skill's
 * documented fallback). Undefined when there is nothing usable.
 */
export function pickAdminUser(users: EnvironmentUser[]): EnvironmentUser | undefined {
  return users.find((u) => u.isAdmin) ?? users[0];
}
