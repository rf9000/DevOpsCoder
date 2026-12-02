import { describe, it, expect, mock, afterEach } from 'bun:test';
import { z } from 'zod';
import type { AgentRunArgs } from '../../src/pipeline/agent-stage.ts';
import type { AppConfig } from '../../src/types/index.ts';
import { createLogger } from '../../src/utils/logger.ts';

// ---------------------------------------------------------------------------
// Module mock — must be declared before the module under test is imported so
// Bun replaces the binding at load time.  We expose a `setQueryImpl` handle
// so individual tests can swap the fake implementation.
// ---------------------------------------------------------------------------
type QueryMessage =
  | { type: 'result'; subtype: 'success'; result: string; total_cost_usd?: number; usage: { input_tokens?: number; output_tokens?: number }; num_turns: number }
  | { type: 'result'; subtype: 'error_max_turns' | 'error_during_generation'; total_cost_usd?: number; usage: { input_tokens?: number; output_tokens?: number }; num_turns: number }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; tool: string; input: unknown }
  | { type: 'assistant'; message: { content: Array<{ type: 'tool_use'; id: string; name: string; input: unknown } | { type: 'text'; text: string }> } };

let _queryImpl: (opts: unknown) => AsyncGenerator<QueryMessage> = async function* defaultImpl() {
  yield {
    type: 'result',
    subtype: 'success',
    result: '{"verdict":"proceed"}',
    total_cost_usd: 0,
    usage: { input_tokens: 10, output_tokens: 5 },
    num_turns: 1,
  };
};

function setQueryImpl(impl: (opts: unknown) => AsyncGenerator<QueryMessage>): void {
  _queryImpl = impl;
}

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: (opts: unknown) => _queryImpl(opts),
}));

// Import AFTER mock.module so the mocked binding is used.
import {
  extractJson,
  buildQueryOptions,
  createClaudeAgentRunner,
  AgentOutputParseError,
  STRUCTURED_OUTPUT_INSTRUCTION,
} from '../../src/services/claude-agent-runner.ts';
import { createToolUsageCollector } from '../../src/services/tool-usage-collector.ts';
import { continiaProcessEnv } from '../../src/services/continia-cli.ts';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------
const baseConfig = {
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
} satisfies AppConfig;

const deps = { config: baseConfig, logger: createLogger() };

const minimalArgs: AgentRunArgs<unknown> = {
  prompt: 'hi',
  schema: z.unknown(),
};

// ---------------------------------------------------------------------------
// extractJson
// ---------------------------------------------------------------------------
describe('extractJson', () => {
  it('returns input as-is when it is already a bare JSON object', () => {
    expect(extractJson('{"a":1}')).toBe('{"a":1}');
  });

  it('strips ```json fences', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it('strips bare ``` fences without a language tag', () => {
    expect(extractJson('```\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it('extracts the outermost JSON object when surrounded by prose', () => {
    expect(extractJson('Sure! {"verdict":"proceed"} that is the answer.'))
      .toBe('{"verdict":"proceed"}');
  });

  it('returns the trimmed input when no JSON object is found', () => {
    expect(extractJson('  no json here  ')).toBe('no json here');
  });
});

// ---------------------------------------------------------------------------
// buildQueryOptions
// ---------------------------------------------------------------------------
describe('buildQueryOptions', () => {
  it('adds an InstructionsLoaded hook when a collector is given', () => {
    const opts = buildQueryOptions(minimalArgs, { ...deps, collector: createToolUsageCollector() });
    const hooks = opts.hooks as Record<string, unknown[]>;
    expect(hooks.InstructionsLoaded).toHaveLength(1);
  });

  it('sets no hooks key without a collector', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect('hooks' in opts).toBe(false);
  });

  it('uses deps.config.claudeModel when args.model is omitted', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect(opts.model).toBe('claude-opus-4-7');
  });

  it('args.model takes precedence over deps.config.claudeModel', () => {
    const opts = buildQueryOptions(
      { ...minimalArgs, model: 'claude-sonnet-4-6' },
      deps,
    );
    expect(opts.model).toBe('claude-sonnet-4-6');
  });

  it('omits pathToClaudeCodeExecutable when the config does not set it', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect('pathToClaudeCodeExecutable' in opts).toBe(false);
  });

  it('forwards claudeCodeExecutablePath as pathToClaudeCodeExecutable', () => {
    // The SDK's own platform probe picks the musl build under Bun on a glibc
    // image and then fails to find a binary there; an explicit path wins.
    const opts = buildQueryOptions(minimalArgs, {
      ...deps,
      config: { ...baseConfig, claudeCodeExecutablePath: '/home/claude/.local/bin/claude' },
    });
    expect(opts.pathToClaudeCodeExecutable).toBe('/home/claude/.local/bin/claude');
  });

  it('gives the session the Continia auth method, and no token in azure-ad mode', () => {
    // Skills such as continia-deploy run the CLI from inside the session.
    const tokenOpts = buildQueryOptions(minimalArgs, deps);
    const tokenEnv = tokenOpts.env as Record<string, string | undefined>;
    expect(tokenEnv.CONTINIA_AUTH_METHOD).toBe('api-token');
    expect(tokenEnv.CONTINIA_API_TOKEN).toBe('tok');

    const adOpts = buildQueryOptions(minimalArgs, {
      ...deps,
      config: { ...baseConfig, continiaAuthMethod: 'azure-ad' },
    });
    const adEnv = adOpts.env as Record<string, string | undefined>;
    expect(adEnv.CONTINIA_AUTH_METHOD).toBe('azure-ad');
    expect('CONTINIA_API_TOKEN' in adEnv).toBe(false);
  });

  it('merges args.env over the base session env', () => {
    const base = buildQueryOptions(minimalArgs, deps).env as Record<string, string | undefined>;
    const opts = buildQueryOptions(
      { ...minimalArgs, env: { GIT_CONFIG_COUNT: '1', CONTINIA_AUTH_METHOD: 'override' } },
      deps,
    );
    const env = opts.env as Record<string, string | undefined>;
    expect(env.GIT_CONFIG_COUNT).toBe('1');
    expect(env.CONTINIA_AUTH_METHOD).toBe('override');
    expect(env.CONTINIA_API_TOKEN).toBe(base.CONTINIA_API_TOKEN);
    expect(env.PATH).toBe(base.PATH);
  });

  it('a call without env gets exactly the base session env', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect(opts.env).toEqual(continiaProcessEnv(baseConfig));
  });

  it('label is not forwarded to the SDK — it is only for the cost log line', () => {
    const opts = buildQueryOptions({ ...minimalArgs, label: 'analyzer' }, deps);
    expect('label' in opts).toBe(false);
  });

  it('systemPrompt uses claude_code preset with STRUCTURED_OUTPUT_INSTRUCTION when no append is given', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    const sp = opts.systemPrompt as { type: string; preset: string; append: string };
    expect(sp.type).toBe('preset');
    expect(sp.preset).toBe('claude_code');
    expect(sp.append).toBe(STRUCTURED_OUTPUT_INSTRUCTION);
  });

  it('combines STRUCTURED_OUTPUT_INSTRUCTION with caller-provided systemPromptAppend', () => {
    const opts = buildQueryOptions(
      { ...minimalArgs, systemPromptAppend: 'Analyzer-specific rules go here.' },
      deps,
    );
    const sp = opts.systemPrompt as { append: string };
    expect(sp.append).toBe(
      `${STRUCTURED_OUTPUT_INSTRUCTION}\n\nAnalyzer-specific rules go here.`,
    );
  });

  it('forwards effort when set', () => {
    const opts = buildQueryOptions({ ...minimalArgs, effort: 'medium' }, deps);
    expect(opts.effort).toBe('medium');
  });

  it('omits optional fields when undefined', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect('effort' in opts).toBe(false);
    expect(opts.maxTurns).toBeUndefined();
    expect(opts.cwd).toBeUndefined();
    expect(opts.canUseTool).toBeUndefined();
    expect(opts.settingSources).toBeUndefined();
  });

  // The defect this replaced: every stage passed canUseTool, and every call
  // set bypassPermissions, which auto-approves before the callback is reached.
  // The Bash allowlist and the path-escape filter were dead code in production.
  it('uses default permission mode so a stage canUseTool filter is actually consulted', () => {
    const canUseTool = async () => ({ behavior: 'allow' as const });
    const opts = buildQueryOptions({ ...minimalArgs, canUseTool }, deps);
    expect(opts.permissionMode).toBe('default');
    expect(opts.canUseTool).toBe(canUseTool);
    expect('allowDangerouslySkipPermissions' in opts).toBe(false);
  });

  it('falls back to bypassPermissions only when no filter was supplied', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect(opts.permissionMode).toBe('bypassPermissions');
    expect(opts.allowDangerouslySkipPermissions).toBe(true);
  });

  it('denies the unattended-useless tools on every call, even with no stage list', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect(opts.disallowedTools).toEqual(['AskUserQuestion', 'ToolSearch']);
  });

  it('does not duplicate a tool the stage already denied', () => {
    const opts = buildQueryOptions(
      { ...minimalArgs, disallowedTools: ['ToolSearch', 'Edit'] },
      deps,
    );
    expect(opts.disallowedTools).toEqual(['AskUserQuestion', 'ToolSearch', 'Edit']);
  });

  // The SDK's own words: allowedTools is "auto-allowed without prompting for
  // permission", and "to restrict which tools are available, use the `tools`
  // option instead". Passing the stage list as allowedTools restricted nothing
  // and shadowed every filter.
  it('puts the stage tool list on `tools`, which is what restricts availability', () => {
    const canUseTool = async () => ({ behavior: 'allow' as const });
    const opts = buildQueryOptions(
      { ...minimalArgs, tools: ['Read', 'Grep', 'Glob', 'Bash'], canUseTool },
      deps,
    );
    expect(opts.tools).toEqual(['Read', 'Grep', 'Glob', 'Bash']);
  });

  it('auto-approves nothing when a filter is supplied, so every call reaches it', () => {
    const canUseTool = async () => ({ behavior: 'allow' as const });
    const opts = buildQueryOptions({ ...minimalArgs, tools: ['Bash'], canUseTool }, deps);
    expect('allowedTools' in opts).toBe(false);
  });

  it('keeps the list as the auto-approve set when there is no filter to shadow', () => {
    const opts = buildQueryOptions({ ...minimalArgs, tools: ['Read'] }, deps);
    expect(opts.allowedTools).toEqual(['Read']);
    expect(opts.tools).toEqual(['Read']);
  });

  // `tools: []` disables every built-in tool, so an absent list must stay absent
  // rather than becoming an empty array as the old allowedTools default did.
  it('omits `tools` entirely when the stage passed no list', () => {
    const opts = buildQueryOptions(minimalArgs, deps);
    expect('tools' in opts).toBe(false);
    expect('allowedTools' in opts).toBe(false);
  });

  it('forwards all optional fields when provided', () => {
    const canUseTool = async () => ({ behavior: 'allow' as const });
    const opts = buildQueryOptions(
      {
        ...minimalArgs,
        tools: ['Read', 'Grep'],
        disallowedTools: ['Edit', 'Write'],
        maxTurns: 20,
        cwd: '/repos/continia-banking',
        canUseTool,
        settingSources: ['project'],
      },
      deps,
    );
    // The stage's list is the AVAILABILITY set, and with a filter present it is
    // deliberately not auto-approved — see the tools/allowedTools tests below.
    expect(opts.tools).toEqual(['Read', 'Grep']);
    expect('allowedTools' in opts).toBe(false);
    expect(opts.disallowedTools).toEqual(['AskUserQuestion', 'ToolSearch', 'Edit', 'Write']);
    expect(opts.maxTurns).toBe(20);
    expect(opts.cwd).toBe('/repos/continia-banking');
    expect(opts.canUseTool).toBe(canUseTool);
    expect(opts.settingSources).toEqual(['project']);
  });
});

// ---------------------------------------------------------------------------
// createClaudeAgentRunner — cost and AbortSignal tests
// ---------------------------------------------------------------------------
describe('createClaudeAgentRunner', () => {
  it('feeds every message to the collector', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
      };
      yield {
        type: 'result', subtype: 'success', result: '{}',
        total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1,
      } as const;
    });
    const collector = createToolUsageCollector();
    await createClaudeAgentRunner({ ...deps, collector }).run({ prompt: 'x', schema: z.unknown() });
    const rec = collector.record({ runId: 'r', workItemId: 1, at: 'a' });
    expect(rec.tools).toEqual({ Read: 1 });
  });

  it('appends the label to the cost log line so spend is attributable', async () => {
    const lines: string[] = [];
    const logger = { ...createLogger(), info: (m: string) => lines.push(m) };
    setQueryImpl(async function* () {
      yield {
        type: 'result', subtype: 'success', result: '{}',
        total_cost_usd: 1.25, usage: { input_tokens: 7, output_tokens: 9 }, num_turns: 4,
      } as const;
    });
    await createClaudeAgentRunner({ config: baseConfig, logger }).run({
      prompt: 'x', schema: z.unknown(), label: 'reviewer:security',
    });
    expect(lines.some((l) => l.endsWith('| reviewer:security'))).toBe(true);
    expect(lines.some((l) => l.includes('$1.2500'))).toBe(true);
  });

  it('omits the trailing separator when no label is given', async () => {
    const lines: string[] = [];
    const logger = { ...createLogger(), info: (m: string) => lines.push(m) };
    setQueryImpl(async function* () {
      yield {
        type: 'result', subtype: 'success', result: '{}',
        total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1,
      } as const;
    });
    await createClaudeAgentRunner({ config: baseConfig, logger }).run({
      prompt: 'x', schema: z.unknown(),
    });
    expect(lines.some((l) => l.endsWith('turns'))).toBe(true);
  });

  const VerdictSchema = z.object({ verdict: z.enum(['proceed', 'reject']) });

  afterEach(() => {
    setQueryImpl(async function* defaultImpl() {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0,
        usage: { input_tokens: 10, output_tokens: 5 },
        num_turns: 1,
      };
    });
  });

  it('extracts total_cost_usd from a result message', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.42,
        usage: { input_tokens: 10, output_tokens: 5 },
        num_turns: 1,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.costUsd).toBe(0.42);
    expect(res.value).toEqual({ verdict: 'proceed' });
  });

  it('returns costUsd: 0 when total_cost_usd is absent from the result message', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        // total_cost_usd intentionally omitted
        usage: { input_tokens: 10, output_tokens: 5 },
        num_turns: 1,
      } as QueryMessage;
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.costUsd).toBe(0);
    expect(res.value).toEqual({ verdict: 'proceed' });
  });

  it('returns per-call usage: tokens, turns and the model that ran', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.42,
        usage: { input_tokens: 1234, output_tokens: 567 },
        num_turns: 9,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({
      prompt: 'go',
      schema: VerdictSchema,
      model: 'claude-sonnet-5',
    });
    expect(res.usage).toEqual({
      inputTokens: 1234,
      outputTokens: 567,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      turns: 9,
      model: 'claude-sonnet-5',
    });
  });

  it('falls back to the configured model in usage when the call names none', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.1,
        usage: { input_tokens: 1, output_tokens: 1 },
        num_turns: 1,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.usage.model).toBe('claude-opus-4-7');
  });

  it('reports zero tokens and turns in usage when the SDK omits them', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.1,
        usage: {},
        num_turns: 0,
      } as QueryMessage;
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.usage.inputTokens).toBe(0);
    expect(res.usage.outputTokens).toBe(0);
    expect(res.usage.turns).toBe(0);
  });

  it('throws AbortError when the provided signal is already aborted', async () => {
    setQueryImpl(async function* () {
      // Yield a few messages before settling so the loop has time to check abort
      yield { type: 'text', text: 'thinking...' };
      yield { type: 'text', text: 'still thinking...' };
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.01,
        usage: { input_tokens: 5, output_tokens: 3 },
        num_turns: 2,
      };
    });

    const signal = AbortSignal.abort();
    const runner = createClaudeAgentRunner(deps);
    let caught: unknown;
    try {
      await runner.run({ prompt: 'go', schema: VerdictSchema, signal });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('AbortError');
  });

  it('passes args.signal through buildQueryOptions as opts.abortSignal', () => {
    const ctrl = new AbortController();
    const opts = buildQueryOptions(
      {
        prompt: 'p',
        schema: z.any(),
        signal: ctrl.signal,
      } as AgentRunArgs<unknown>,
      { config: baseConfig, logger: createLogger() },
    );
    expect(opts['abortSignal']).toBe(ctrl.signal);
  });

  it('tallies tool_use blocks from assistant messages', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: '1', name: 'Edit', input: {} },
            { type: 'tool_use', id: '2', name: 'Bash', input: {} },
          ],
        },
      };
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.01,
        usage: { input_tokens: 10, output_tokens: 5 },
        num_turns: 1,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.toolUsage).toEqual({ Edit: 1, Bash: 1 });
  });

  // A malformed reply is not a free one — the tokens are bought before the
  // JSON is read. The figure the runner has just logged has to reach the stage
  // that catches the error, or a retrying stage bills a fraction of what it paid.
  it('carries the spend of the failed call on an AgentOutputParseError', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 't1', name: 'ReportFindings', input: {} }],
        },
      };
      yield {
        type: 'result',
        subtype: 'success',
        result: 'Reported 3 findings.',
        total_cost_usd: 0.6665,
        usage: { input_tokens: 40, output_tokens: 12307 },
        num_turns: 22,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const err = await runner
      .run({ prompt: 'go', schema: VerdictSchema })
      .then(() => undefined)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AgentOutputParseError);
    const parseErr = err as AgentOutputParseError;
    expect(parseErr.message).toContain('Failed to parse JSON');
    expect(parseErr.spend?.costUsd).toBe(0.6665);
    expect(parseErr.spend?.toolUsage).toEqual({ ReportFindings: 1 });
    expect(parseErr.spend?.usage.turns).toBe(22);
  });

  it('carries the spend of the failed call on a schema validation error', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"maybe"}',
        total_cost_usd: 0.25,
        usage: { input_tokens: 10, output_tokens: 5 },
        num_turns: 3,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const err = await runner
      .run({ prompt: 'go', schema: VerdictSchema })
      .then(() => undefined)
      .catch((e: unknown) => e);

    expect((err as AgentOutputParseError).message).toContain('Schema validation failed');
    expect((err as AgentOutputParseError).spend?.costUsd).toBe(0.25);
  });

  it('captures the cache token counters from the result message', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 4.87,
        usage: {
          input_tokens: 194,
          output_tokens: 61_226,
          cache_creation_input_tokens: 24_010,
          cache_read_input_tokens: 1_204_880,
        },
        num_turns: 114,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.usage.inputTokens).toBe(194);
    expect(res.usage.cacheCreationInputTokens).toBe(24_010);
    expect(res.usage.cacheReadInputTokens).toBe(1_204_880);
  });

  // Some SDK versions declare these nullable. A null must read as 0, not NaN —
  // a single NaN poisons every total downstream of it.
  it('treats null cache counters as zero', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.1,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
        },
        num_turns: 1,
      } as never;
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.usage.cacheCreationInputTokens).toBe(0);
    expect(res.usage.cacheReadInputTokens).toBe(0);
  });

  it('returns empty toolUsage when no tool_use blocks are present', async () => {
    setQueryImpl(async function* () {
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: 'thinking...' }],
        },
      };
      yield {
        type: 'result',
        subtype: 'success',
        result: '{"verdict":"proceed"}',
        total_cost_usd: 0.01,
        usage: { input_tokens: 10, output_tokens: 5 },
        num_turns: 1,
      };
    });

    const runner = createClaudeAgentRunner(deps);
    const res = await runner.run({ prompt: 'go', schema: VerdictSchema });
    expect(res.toolUsage).toEqual({});
  });
});
