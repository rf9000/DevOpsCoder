import { describe, expect, it, mock } from 'bun:test';
import { createInitialState } from '../../src/pipeline/orchestrator.ts';
import type { AgentRunArgs, AgentRunner } from '../../src/pipeline/agent-stage.ts';
import type { PipelineContext } from '../../src/pipeline/stage.ts';
import type { PrFixConfig } from '../../src/prfix/config.ts';
import {
  MAX_PR_DESCRIPTION_CHARS,
  MAX_PR_TITLE_CHARS,
  buildDescriptionPrompt,
  createUpdateDescriptionStage,
  proposalFrom,
  proposeDescription,
  type DescriptionOutput,
  type ProposeDescriptionDeps,
} from '../../src/prfix/pr-description.ts';
import { buildReview } from '../../src/prfix/review.ts';
import type { PrFixGit } from '../../src/prfix/prfix-git.ts';
import type { CommentFixOutput, DescriptionProposal } from '../../src/prfix/types.ts';
import { AgentOutputParseError } from '../../src/services/claude-agent-runner.ts';
import type { PipelineCostInfo, PipelineState, PullRequestDetails } from '../../src/types/index.ts';

const PAT = 'secret-pat-value';
const id = (s: string) => s;
const current = { title: 'Add trimmed telemetry', description: '- trims three dimensions\n- adds a helper' };

const usage = { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, turns: 1, model: 'm' };

function pr(over: Partial<PullRequestDetails> = {}): PullRequestDetails {
  return {
    id: 7,
    status: 'active',
    title: current.title,
    description: current.description,
    sourceRefName: 'refs/heads/f',
    targetRefName: 'refs/heads/main',
    headCommit: 'aaa',
    isDraft: false,
    url: 'u',
    ...over,
  };
}

function heldState(over: Partial<CommentFixOutput> = {}): PipelineState {
  const state = createInitialState(7, 'pr-7', new Date('2026-12-03T10:00:00Z'));
  state.outputs.prFixInput = { pullRequestId: 7, repository: 'Repo' };
  state.outputs.worktree = { path: '/wt', branch: 'prfix/pr-7', baseSha: 'base', targetSha: 't' };
  const cf: CommentFixOutput = {
    rebase: false,
    startHead: 'aaa',
    headBeforeFix: 'aaa',
    headSha: 'bbb',
    threads: [],
    dropped: [],
    results: [],
    rounds: [],
    verdict: 'green',
    ...over,
  };
  state.outputs.commentFix = cf;
  return state;
}

const heldStateBase = heldState;
const cfOf = (s: PipelineState) => s.outputs.commentFix as CommentFixOutput;

function deps(run: (args: AgentRunArgs<DescriptionOutput>) => Promise<DescriptionOutput>, over: Partial<ProposeDescriptionDeps> = {}) {
  const calls: AgentRunArgs<DescriptionOutput>[] = [];
  const warn = mock((_m: string) => {});
  const runner = {
    run: async (args: AgentRunArgs<DescriptionOutput>) => {
      calls.push(args);
      return { value: await run(args), costUsd: 0.2, toolUsage: {}, usage };
    },
  } as unknown as AgentRunner;
  const d: ProposeDescriptionDeps = {
    prfix: { app: { pat: PAT, repositoryName: 'Repo', maxCostUsdPerWi: 10, stepModel: {}, claudeModel: 'm' } } as unknown as PrFixConfig,
    runner,
    ado: { getPullRequest: async () => pr() },
    git: { diff: async (_p: string, from: string, to: string) => `diff ${from}..${to}` } as Pick<PrFixGit, 'diff'>,
    logger: { info: () => {}, warn, error: () => {}, debug: () => {} } as unknown as ProposeDescriptionDeps['logger'],
    promptTemplate: 'SYSTEM',
    ...over,
  };
  return { d, calls, warn };
}

describe('proposalFrom', () => {
  it('is null when the model reports no change, or returns the current text', () => {
    expect(proposalFrom({ change: false, title: 'x', description: 'y', reason: 'r' }, current, id)).toBeNull();
    expect(proposalFrom({ change: true, title: current.title, description: current.description }, current, id)).toBeNull();
    expect(proposalFrom({ change: true, title: null, description: null }, current, id)).toBeNull();
  });

  it('keeps the current title when none is returned, and the current description when it is null', () => {
    expect(proposalFrom({ change: true, title: '  ', description: 'new text', reason: 'because' }, current, id)).toEqual({
      basedOn: current,
      title: current.title,
      description: 'new text',
      reason: 'because',
    });
    expect(proposalFrom({ change: true, title: 'New title', description: null }, current, id)).toMatchObject({
      title: 'New title',
      description: current.description,
      reason: '',
    });
  });

  it('an empty description is a real answer, not a missing one', () => {
    expect(proposalFrom({ change: true, title: 'T', description: '' }, current, id)?.description).toBe('');
  });

  it('redacts every string and refuses text ADO would not take', () => {
    const redact = (s: string) => s.replaceAll(PAT, '***');
    const p = proposalFrom({ change: true, title: `t ${PAT}`, description: `d ${PAT}`, reason: `r ${PAT}` }, current, redact);
    expect(JSON.stringify(p)).not.toContain(PAT);
    expect(() => proposalFrom({ change: true, title: 'x'.repeat(MAX_PR_TITLE_CHARS + 1), description: 'd' }, current, id)).toThrow(/title/);
    expect(() => proposalFrom({ change: true, title: 't', description: 'x'.repeat(MAX_PR_DESCRIPTION_CHARS + 1) }, current, id)).toThrow(
      /description/,
    );
  });
});

describe('buildDescriptionPrompt', () => {
  it('carries the text and both diffs, and fences text that contains a fence', () => {
    const p = buildDescriptionPrompt({ prId: 7, title: 'T', description: 'a\n```\nb', diff: 'WHOLE', fixDiff: 'FIX' });
    expect(p).toContain('PR 7');
    expect(p).toContain('WHOLE');
    expect(p).toContain('FIX');
    expect(p).toContain('````\na\n```\nb\n````');
    expect(buildDescriptionPrompt({ prId: 7, title: 'T', description: ' ', diff: '', fixDiff: '' })).toContain('_(empty)_');
  });
});

describe('proposeDescription', () => {
  it('stores a proposal for a green head, with no tools and the fix diff in the prompt, and bills the call', async () => {
    const { d, calls } = deps(async () => ({ change: true, title: 'Add telemetry helper', description: '- adds a helper', reason: 'trim removed' }));
    const state = heldState();
    await proposeDescription(d, state);
    expect(cfOf(state).description).toEqual({
      basedOn: current,
      title: 'Add telemetry helper',
      description: '- adds a helper',
      reason: 'trim removed',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tools).toEqual([]);
    expect(calls[0]!.prompt).toContain('diff aaa..bbb');
    expect(calls[0]!.prompt).toContain('diff base..bbb');
    expect(calls[0]!.prompt).toContain(current.title);
    expect(await calls[0]!.canUseTool!('Read', {})).toMatchObject({ behavior: 'deny' });
    expect((state.outputs.cost as PipelineCostInfo).perStage['pr-description']).toMatchObject({ usd: 0.2, calls: 1 });
  });

  it('stores null when the text still holds', async () => {
    const { d } = deps(async () => ({ change: false }));
    const state = heldState();
    await proposeDescription(d, state);
    expect(cfOf(state).description).toBeNull();
  });

  it('makes no call for a head that is not green, a job without a fix commit, or a spent cost cap', async () => {
    for (const state of [heldState({ verdict: 'red' }), heldState({ verdict: null }), heldState({ headSha: 'aaa' })]) {
      const { d, calls } = deps(async () => ({ change: false }));
      await proposeDescription(d, state);
      expect(calls).toHaveLength(0);
      expect(cfOf(state)).not.toHaveProperty('description');
    }
    const { d, calls, warn } = deps(async () => ({ change: false }));
    const capped = heldState();
    capped.outputs.cost = { total: 11, perStage: {} };
    await proposeDescription(d, capped);
    expect(calls).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('never throws: a failed read, a failed call and an unusable answer all leave no proposal and drop an older one', async () => {
    const stale: DescriptionProposal = { basedOn: current, title: 'old', description: 'old', reason: 'old' };
    const failures: Array<ReturnType<typeof deps>> = [
      deps(async () => ({ change: false }), { ado: { getPullRequest: async () => { throw new Error(`401 ${PAT}`); } } }),
      deps(async () => { throw new Error('boom'); }),
      deps(async () => ({ change: true, title: 'x'.repeat(MAX_PR_TITLE_CHARS + 1), description: 'd' })),
    ];
    for (const { d, warn } of failures) {
      const state = heldState({ description: stale });
      await proposeDescription(d, state);
      expect(cfOf(state)).not.toHaveProperty('description');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain(PAT);
    }
  });

  it('bills a reply that failed to parse', async () => {
    const { d } = deps(async () => {
      throw new AgentOutputParseError('bad', 'raw', { costUsd: 0.3, toolUsage: {}, usage });
    });
    const state = heldState();
    await proposeDescription(d, state);
    expect((state.outputs.cost as PipelineCostInfo).perStage['pr-description']).toMatchObject({ usd: 0.3 });
  });
});

describe('update-description stage', () => {
  const proposal: DescriptionProposal = { basedOn: current, title: 'New title', description: current.description, reason: 'r' };
  const ctx = (dryRun = false) =>
    ({
      config: { pat: PAT, repositoryName: 'Repo', dryRun },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    }) as unknown as PipelineContext;
  function setup(read: () => Promise<PullRequestDetails> = async () => pr()) {
    const updatePullRequest = mock(async (_r: string, _id: number, _c: { title?: string; description?: string }) => {});
    return { stage: createUpdateDescriptionStage({ ado: { getPullRequest: read, updatePullRequest } }), updatePullRequest };
  }
  const approved = (over: Partial<CommentFixOutput> = {}) => {
    const s = heldState({ description: proposal, updateDescription: true, ...over });
    s.outputs.pushed = true;
    return s;
  };

  it('runs only for a pushed comment job', () => {
    const { stage } = setup();
    const notPushed = heldState({ description: proposal, updateDescription: true });
    expect(stage.canRun(notPushed)).toBe(false);
    expect(stage.canRun(approved())).toBe(true);
  });

  it('writes only the fields that changed', async () => {
    const { stage, updatePullRequest } = setup();
    const state = await stage.execute(approved(), ctx());
    expect(updatePullRequest).toHaveBeenCalledTimes(1);
    expect(updatePullRequest.mock.calls[0]?.slice(0, 3)).toEqual(['Repo', 7, { title: 'New title' }]);
    expect(state.outputs.descriptionUpdate).toBe('updated');
  });

  it('does nothing when the approver did not ask, there is no proposal, or the run is a dry run', async () => {
    for (const [state, c] of [
      [approved({ updateDescription: false }), ctx()],
      [approved({ description: null }), ctx()],
      [approved(), ctx(true)],
    ] as const) {
      const { stage, updatePullRequest } = setup();
      const out = await stage.execute(state, c);
      expect(updatePullRequest).not.toHaveBeenCalled();
      expect(out.outputs).not.toHaveProperty('descriptionUpdate');
    }
  });

  it('skips when the PR text was edited after the proposal', async () => {
    for (const edited of [pr({ title: 'someone renamed it' }), pr({ description: 'someone edited it' })]) {
      const { stage, updatePullRequest } = setup(async () => edited);
      const out = await stage.execute(approved(), ctx());
      expect(updatePullRequest).not.toHaveBeenCalled();
      expect(out.outputs.descriptionUpdate).toBe('skipped');
    }
  });

  it('never throws: a failed read or write is recorded as failed', async () => {
    const read = setup(async () => { throw new Error('ADO down'); });
    expect((await read.stage.execute(approved(), ctx())).outputs.descriptionUpdate).toBe('failed');
    const write = setup();
    write.updatePullRequest.mockImplementation(async () => { throw new Error('403'); });
    expect((await write.stage.execute(approved(), ctx())).outputs.descriptionUpdate).toBe('failed');
  });
});

describe('review', () => {
  const git = { diff: async () => 'd' } as unknown as PrFixGit;
  const proposal: DescriptionProposal = { basedOn: current, title: 'New title', description: 'new', reason: 'r' };
  const thread = { threadId: 1, file: null, line: null, firstCommentId: 1, comments: [], instruction: null };
  // A held comment job as the review reads it: the PR from intake and one chosen thread.
  const heldState = (over: Partial<CommentFixOutput> = {}): PipelineState => {
    const s = heldStateBase({ threads: [thread], ...over });
    s.outputs.prFixInput = { pullRequestId: 7, repository: 'Repo', pr: pr() };
    return s;
  };

  it('shows the proposal next to the current text for a green head only', async () => {
    const green = await buildReview(git, PAT, heldState({ description: proposal }).outputs);
    expect(green.description).toEqual({
      currentTitle: current.title,
      currentDescription: current.description,
      title: 'New title',
      description: 'new',
      reason: 'r',
    });
    expect(await buildReview(git, PAT, heldState({ description: proposal, verdict: 'red' }).outputs)).not.toHaveProperty('description');
    expect(await buildReview(git, PAT, heldState({ description: null }).outputs)).not.toHaveProperty('description');
    expect(await buildReview(git, PAT, heldState().outputs)).not.toHaveProperty('description');
  });
});
