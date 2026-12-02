import { describe, it, expect, mock } from 'bun:test';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createPrCommentStage,
  createPrIntakeStage,
  createPrWorktreeStage,
  createPushRebasedStage,
  createReplyThreadsStage,
} from '../../src/prfix/stages.ts';
import { renderSuccessComment } from '../../src/prfix/comment.ts';
import type { PrFixGit } from '../../src/prfix/prfix-git.ts';
import {
  NoChangesError,
  PrUpToDateError,
  finalHeadSha,
  isCommentJob,
  type CommentFixOutput,
  type PrFixInput,
  type RebaseOutput,
} from '../../src/prfix/types.ts';
import type { PullRequestThread } from '../../src/types/index.ts';
import type { AdoClient } from '../../src/sdk/azure-devops-client.ts';
import type { PipelineContext } from '../../src/pipeline/stage.ts';
import type { PipelineState, PullRequestDetails, WorktreeContext } from '../../src/types/index.ts';
import { makeTestConfig } from '../helpers/app-config.ts';

const PR: PullRequestDetails = {
  id: 42,
  status: 'active',
  title: 'My PR',
  sourceRefName: 'refs/heads/feature',
  targetRefName: 'refs/heads/main',
  headCommit: 'head000',
  isDraft: false,
  url: 'https://example/pr/42',
};

const REBASE: RebaseOutput = {
  preRebaseSha: 'pre0000',
  targetSha: 'target0',
  newHeadSha: 'new0000',
  commitsReplayed: 2,
  conflicts: [],
};

const FULL_INPUT = { pullRequestId: 42, repository: 'repo', pr: PR };

function makeState(outputs: Record<string, unknown> = {}): PipelineState {
  return {
    workItemId: 0,
    slug: 'pr-42',
    startedAt: '2026-11-16T00:00:00.000Z',
    updatedAt: '2026-11-16T00:00:00.000Z',
    currentStage: null,
    history: [],
    outputs: {
      prFixInput: { pullRequestId: 42, repository: 'repo' },
      ...outputs,
    },
  };
}

function makeCtx(dryRun = false): PipelineContext {
  return {
    config: makeTestConfig({}, { dryRun, skipBuildTest: false }),
    logger: { info: mock(() => {}), warn: mock(() => {}), error: mock(() => {}) },
    abortFlag: { aborted: false },
    signal: new AbortController().signal,
    now: () => new Date('2026-11-16T00:00:00.000Z'),
  };
}

function fakeAdo(pr: PullRequestDetails) {
  const getPullRequest = mock(async (_r: string, _id: number, _o?: unknown) => pr);
  const createPullRequestThread = mock(async (_a: unknown, _o?: unknown) => {});
  return {
    ado: { getPullRequest, createPullRequestThread } as unknown as AdoClient,
    getPullRequest,
    createPullRequestThread,
  };
}

describe('pr-intake', () => {
  it('refuses a non-active PR', async () => {
    const { ado } = fakeAdo({ ...PR, status: 'completed' });
    const stage = createPrIntakeStage({ ado });
    expect(stage.costFree).toBe(true);
    await expect(stage.execute(makeState(), makeCtx())).rejects.toThrow('PR 42 is completed, not active');
  });

  it('refuses a PR with no source or target branch', async () => {
    for (const bad of [{ sourceRefName: '' }, { targetRefName: '' }]) {
      const { ado } = fakeAdo({ ...PR, ...bad });
      await expect(createPrIntakeStage({ ado }).execute(makeState(), makeCtx())).rejects.toThrow(
        /PR 42 has no source\/target branch/,
      );
    }
  });

  it('writes prFixInput.pr and a synthetic wiContext', async () => {
    const { ado, getPullRequest } = fakeAdo(PR);
    const out = await createPrIntakeStage({ ado }).execute(makeState(), makeCtx());
    expect(getPullRequest.mock.calls[0]?.[0]).toBe('repo');
    expect(getPullRequest.mock.calls[0]?.[1]).toBe(42);
    expect((out.outputs.prFixInput as PrFixInput).pr).toEqual(PR);
    expect(out.outputs.wiContext).toMatchObject({ id: 42, title: 'My PR', workItemType: 'Pull Request' });
  });
});

function thread(id: number, status: string): PullRequestThread {
  return {
    id,
    status,
    isDeleted: false,
    filePath: '/a.al',
    line: 3,
    comments: [{ id: 1, author: 'Ann', content: 'fix', publishedAt: '2026-11-01T00:00:00Z', isText: true, isDeleted: false }],
  };
}

function commentFix(over: Partial<CommentFixOutput> = {}): CommentFixOutput {
  return {
    rebase: false,
    startHead: 'start00',
    headBeforeFix: '',
    headSha: '',
    threads: [
      { threadId: 7, file: '/a.al', line: 3, firstCommentId: 1, comments: [], instruction: null },
    ],
    dropped: [],
    results: [],
    rounds: [],
    verdict: null,
    ...over,
  };
}

describe('finalHeadSha with a comment fix', () => {
  it('prefers the comment-fix head over the renumber commit', () => {
    const out = {
      commentFix: commentFix({ headSha: 'fix0000' }),
      renumber: { commit: 'ren0000', renumbered: [], reserved: [] },
      rebase: REBASE,
    };
    expect(finalHeadSha(out)).toBe('fix0000');
  });

  it('falls back to startHead when nothing else is set', () => {
    expect(finalHeadSha({ commentFix: commentFix() })).toBe('start00');
    expect(finalHeadSha({})).toBeNull();
  });
});

describe('pr-intake comment threads', () => {
  function adoWithThreads(threads: PullRequestThread[]) {
    const listPullRequestThreads = mock(async (_r: string, _id: number, _o?: unknown) => threads);
    const { ado } = fakeAdo(PR);
    (ado as unknown as { listPullRequestThreads: unknown }).listPullRequestThreads = listPullRequestThreads;
    return { ado, listPullRequestThreads };
  }
  const inputWith = (extra: Record<string, unknown>) => ({ pullRequestId: 42, repository: 'repo', ...extra });

  it('snapshots chosen threads into commentFix', async () => {
    const { ado } = adoWithThreads([thread(7, 'active'), thread(9, 'fixed')]);
    const state = makeState({ prFixInput: inputWith({ threads: [{ threadId: 7, instruction: 'x' }, { threadId: 9 }] }) });
    const out = await createPrIntakeStage({ ado }).execute(state, makeCtx());
    const cf = out.outputs.commentFix as CommentFixOutput;
    expect(cf.threads.length).toBe(1);
    expect(cf.dropped[0]?.threadId).toBe(9);
    expect(cf.startHead).toBe(PR.headCommit);
    expect(cf.rebase).toBe(false);
    expect(cf.headSha).toBe('');
    expect(cf.verdict).toBeNull();
  });

  it('throws NoChangesError when every thread is dropped and rebase is off', async () => {
    const { ado } = adoWithThreads([thread(9, 'fixed')]);
    const state = makeState({ prFixInput: inputWith({ threads: [{ threadId: 9 }] }) });
    const p = createPrIntakeStage({ ado }).execute(state, makeCtx());
    await expect(p).rejects.toBeInstanceOf(NoChangesError);
    await expect(
      createPrIntakeStage({ ado }).execute(makeState({ prFixInput: inputWith({ threads: [{ threadId: 9 }] }) }), makeCtx()),
    ).rejects.toThrow(/every chosen thread was dropped: 9: /);
  });

  it('does not throw with rebase on, and the job is not a comment job', async () => {
    const { ado } = adoWithThreads([thread(9, 'fixed')]);
    const state = makeState({ prFixInput: inputWith({ threads: [{ threadId: 9 }], rebase: true }) });
    const out = await createPrIntakeStage({ ado }).execute(state, makeCtx());
    expect((out.outputs.commentFix as CommentFixOutput).rebase).toBe(true);
    expect(isCommentJob(out.outputs)).toBe(false);
  });

  it('without threads does not call listPullRequestThreads', async () => {
    const { ado, listPullRequestThreads } = adoWithThreads([]);
    const out = await createPrIntakeStage({ ado }).execute(makeState(), makeCtx());
    expect(listPullRequestThreads.mock.calls.length).toBe(0);
    expect(out.outputs.commentFix).toBeUndefined();
  });
});

describe('pr-worktree', () => {
  const wt = { path: '/w/p', branch: 'b', baseSha: 'head000', targetSha: 'target0' };
  const gitOf = (upToDate: boolean) =>
    ({
      createWorktree: mock(async (_a: unknown) => wt),
      isUpToDate: mock(async (_p: string, _t: string) => upToDate),
      mergeBase: mock(async (_p: string, _t: string) => 'merge00'),
    }) as unknown as PrFixGit;

  it('sets baseSha to the merge base for a comment job without rebase, even when up to date', async () => {
    const git = gitOf(true);
    const state = makeState({ prFixInput: FULL_INPUT, commentFix: commentFix({ rebase: false }) });
    const out = await createPrWorktreeStage({ git }).execute(state, makeCtx());
    expect((git.mergeBase as ReturnType<typeof mock>).mock.calls[0]).toEqual(['/w/p', 'target0']);
    expect((out.outputs.worktree as WorktreeContext).baseSha).toBe('merge00');
  });

  it('turns rebase off for an up-to-date comment job', async () => {
    const git = gitOf(true);
    const state = makeState({ prFixInput: FULL_INPUT, commentFix: commentFix({ rebase: true }) });
    const out = await createPrWorktreeStage({ git }).execute(state, makeCtx());
    expect((out.outputs.commentFix as CommentFixOutput).rebase).toBe(false);
  });

  it('keeps rebase on for a comment job that is behind its target', async () => {
    const git = gitOf(false);
    const state = makeState({ prFixInput: FULL_INPUT, commentFix: commentFix({ rebase: true }) });
    const out = await createPrWorktreeStage({ git }).execute(state, makeCtx());
    expect((out.outputs.commentFix as CommentFixOutput).rebase).toBe(true);
    expect((out.outputs.worktree as WorktreeContext).baseSha).toBe('head000');
  });

  it('creates the worktree and records it', async () => {
    const git = gitOf(false);
    const out = await createPrWorktreeStage({ git }).execute(makeState({ prFixInput: FULL_INPUT }), makeCtx());
    expect(out.outputs.worktree).toEqual(wt);
    expect((git.createWorktree as ReturnType<typeof mock>).mock.calls[0]?.[0]).toEqual({
      pullRequestId: 42,
      sourceRefName: 'refs/heads/feature',
      targetRefName: 'refs/heads/main',
      headCommit: 'head000',
    });
  });

  it('applies every worktree overlay dir to the new worktree, in order', async () => {
    const git = gitOf(false);
    const applyOverlay = mock((_src: string, _wt: string) => [] as string[]);
    const ctx = makeCtx();
    ctx.config = { ...ctx.config, worktreeOverlayDirs: ['/overlay/team', '/overlay/extra'] };
    await createPrWorktreeStage({ git, applyOverlay }).execute(makeState({ prFixInput: FULL_INPUT }), ctx);
    expect(applyOverlay.mock.calls).toEqual([
      ['/overlay/team', '/w/p'],
      ['/overlay/extra', '/w/p'],
    ]);
  });

  it('copies a real overlay into the worktree (default copier)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prfix-overlay-'));
    try {
      const overlayDir = join(root, 'overlay');
      const wtPath = join(root, 'wt');
      mkdirSync(join(overlayDir, 'Banking Rulesets'), { recursive: true });
      writeFileSync(join(overlayDir, 'Banking Rulesets', '.cli-ruleset.json'), '{}', 'utf-8');
      execFileSync('git', ['init', '-q', wtPath]);
      const git = {
        createWorktree: mock(async (_a: unknown) => ({ ...wt, path: wtPath })),
        isUpToDate: mock(async () => false),
      } as unknown as PrFixGit;
      const ctx = makeCtx();
      ctx.config = { ...ctx.config, worktreeOverlayDirs: [overlayDir] };
      await createPrWorktreeStage({ git }).execute(makeState({ prFixInput: FULL_INPUT }), ctx);
      expect(existsSync(join(wtPath, 'Banking Rulesets', '.cli-ruleset.json'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws PrUpToDateError when up to date, after the worktree exists', async () => {
    const git = gitOf(true);
    const p = createPrWorktreeStage({ git }).execute(makeState({ prFixInput: FULL_INPUT }), makeCtx());
    await expect(p).rejects.toBeInstanceOf(PrUpToDateError);
    expect(git.createWorktree).toHaveBeenCalled();
  });
});

describe('push-rebased', () => {
  const worktree: WorktreeContext = { path: '/w/p', branch: 'b', baseSha: 'target0' };
  const mk = () => {
    const push = mock(async (_a: unknown) => {});
    const headSha = mock(async (_p: string) => 'new0000');
    return { git: { push, headSha } as unknown as PrFixGit, push };
  };
  const st = () => makeState({ prFixInput: FULL_INPUT, worktree, rebase: REBASE });

  it('passes preRebaseSha as the lease', async () => {
    const { git, push } = mk();
    const out = await createPushRebasedStage({ git }).execute(st(), makeCtx());
    expect(push.mock.calls[0]?.[0]).toEqual({
      path: '/w/p',
      sourceRefName: 'refs/heads/feature',
      expectedRemoteSha: 'pre0000',
    });
    expect(out.outputs.pushedCommit).toBe('new0000');
    expect(out.outputs.pushed).toBe(true);
  });

  it('does not push in a dry run but records the commit', async () => {
    const { git, push } = mk();
    const out = await createPushRebasedStage({ git }).execute(st(), makeCtx(true));
    expect(push).not.toHaveBeenCalled();
    expect(out.outputs.pushedCommit).toBe('new0000');
    expect(out.outputs.pushed).toBeUndefined();
  });

  it('does not mark the branch pushed when the push fails', async () => {
    const { git, push } = mk();
    push.mockImplementation(async () => { throw new Error('rejected'); });
    const state = st();
    await expect(createPushRebasedStage({ git }).execute(state, makeCtx())).rejects.toThrow('rejected');
    expect(state.outputs.pushed).toBeUndefined();
  });

  describe('without a rebase', () => {
    const mkPlain = () => {
      const push = mock(async (_a: unknown) => {});
      const pushPlain = mock(async (_a: unknown) => {});
      const headSha = mock(async (_p: string) => 'fix0000');
      return { git: { push, pushPlain, headSha } as unknown as PrFixGit, push, pushPlain };
    };
    const noRebase = () => makeState({ prFixInput: FULL_INPUT, worktree, commentFix: commentFix({ rebase: false }) });

    it('push-rebased without a rebase output pushes plain, leased on the start head', async () => {
      const { git, push, pushPlain } = mkPlain();
      const out = await createPushRebasedStage({ git }).execute(noRebase(), makeCtx());
      expect(pushPlain.mock.calls[0]?.[0]).toEqual({
        path: '/w/p',
        sourceRefName: 'refs/heads/feature',
        expectedRemoteSha: 'start00',
      });
      expect(push).not.toHaveBeenCalled();
      expect(out.outputs.pushedCommit).toBe('fix0000');
      expect(out.outputs.pushed).toBe(true);
    });

    it('push-rebased with a rebase output still uses the lease push', async () => {
      const { git, push, pushPlain } = mkPlain();
      const state = makeState({ prFixInput: FULL_INPUT, worktree, rebase: REBASE, commentFix: commentFix({ rebase: true }) });
      await createPushRebasedStage({ git }).execute(state, makeCtx());
      expect(push).toHaveBeenCalledTimes(1);
      expect(pushPlain).not.toHaveBeenCalled();
    });

    it('push-rebased in a dry run pushes nothing in either mode', async () => {
      const { git, push, pushPlain } = mkPlain();
      const plain = await createPushRebasedStage({ git }).execute(noRebase(), makeCtx(true));
      const rebased = await createPushRebasedStage({ git }).execute(st(), makeCtx(true));
      expect(push).not.toHaveBeenCalled();
      expect(pushPlain).not.toHaveBeenCalled();
      expect(plain.outputs.pushed).toBeUndefined();
      expect(rebased.outputs.pushed).toBeUndefined();
    });

    it('needs a rebase or a comment fix', async () => {
      const { git } = mkPlain();
      const state = makeState({ prFixInput: FULL_INPUT, worktree });
      await expect(createPushRebasedStage({ git }).execute(state, makeCtx())).rejects.toThrow(/rebase or a comment fix/);
    });
  });
});

describe('pr-comment without a rebase', () => {
  it('posts the comment-job variant', async () => {
    const { ado, createPullRequestThread } = fakeAdo(PR);
    const cf = commentFix({
      headSha: 'fix0000',
      results: [{ threadId: 7, action: 'fixed', text: 'done' }],
    });
    const state = makeState({ prFixInput: FULL_INPUT, commentFix: cf, pushedCommit: 'fix0000' });
    await createPrCommentStage({ ado }).execute(state, makeCtx());
    const content = (createPullRequestThread.mock.calls[0]?.[0] as { content: string }).content;
    expect(content).toBe(
      renderSuccessComment({ pr: PR, commentFix: cf, newHead: 'fix0000', skippedVerification: false, keepEnv: false }),
    );
    expect(content).toContain('## Review comments addressed');
  });

  it('throws without a rebase or a comment fix', async () => {
    const { ado } = fakeAdo(PR);
    const state = makeState({ prFixInput: FULL_INPUT });
    await expect(createPrCommentStage({ ado }).execute(state, makeCtx())).rejects.toThrow(/rebase or a comment fix/);
  });
});

describe('reply-threads', () => {
  const cf = () =>
    commentFix({
      headSha: 'fix0000',
      threads: [
        { threadId: 7, file: '/a.al', line: 3, firstCommentId: 11, comments: [], instruction: null },
        { threadId: 8, file: null, line: null, firstCommentId: 21, comments: [], instruction: null },
      ],
      results: [
        { threadId: 7, action: 'fixed', text: 'renamed' },
        { threadId: 8, action: 'declined', text: 'not needed' },
        { threadId: 99, action: 'fixed', text: 'orphan' },
      ],
    });
  const pushedState = () => makeState({ prFixInput: FULL_INPUT, commentFix: cf(), pushed: true, pushedCommit: 'fix0000' });
  const mkAdo = () => {
    const reply = mock(async (_a: unknown, _o?: unknown) => {});
    return { ado: { replyToPullRequestThread: reply } as unknown as AdoClient, reply };
  };

  it('replies once per result, parented on the first comment', async () => {
    const { ado, reply } = mkAdo();
    await createReplyThreadsStage({ ado }).execute(pushedState(), makeCtx());
    expect(reply).toHaveBeenCalledTimes(2);
    expect(reply.mock.calls[0]?.[0]).toEqual({
      repositoryName: 'repo',
      pullRequestId: 42,
      threadId: 7,
      parentCommentId: 11,
      content: 'Fixed in `fix0000`: renamed',
    });
    expect(reply.mock.calls[1]?.[0]).toEqual({
      repositoryName: 'repo',
      pullRequestId: 42,
      threadId: 8,
      parentCommentId: 21,
      content: 'Not changed: not needed',
    });
  });

  it('continues after a failed reply and does not throw', async () => {
    const { ado, reply } = mkAdo();
    reply.mockImplementationOnce(async () => {
      throw new Error('ado down');
    });
    const ctx = makeCtx();
    await createReplyThreadsStage({ ado }).execute(pushedState(), ctx);
    expect(reply).toHaveBeenCalledTimes(2);
    const warn = ctx.logger.warn as ReturnType<typeof mock>;
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ado down'))).toBe(true);
  });

  it('redacts the PAT from a failure it logs', async () => {
    const { ado, reply } = mkAdo();
    reply.mockImplementationOnce(async () => {
      throw new Error('boom secret-pat-value');
    });
    const ctx = makeCtx();
    ctx.config = { ...ctx.config, pat: 'secret-pat-value' };
    await createReplyThreadsStage({ ado }).execute(pushedState(), ctx);
    const warn = ctx.logger.warn as ReturnType<typeof mock>;
    expect(warn.mock.calls.some((c) => String(c[0]).includes('secret-pat-value'))).toBe(false);
  });

  it('does not run when nothing was pushed', () => {
    const { ado } = mkAdo();
    const stage = createReplyThreadsStage({ ado });
    expect(stage.name).toBe('reply-threads');
    expect(stage.canRun(makeState({ prFixInput: FULL_INPUT, commentFix: cf() }))).toBe(false);
    expect(stage.canRun(makeState({ prFixInput: FULL_INPUT, pushed: true }))).toBe(false);
    expect(stage.canRun(pushedState())).toBe(true);
  });

  it('posts nothing in a dry run', async () => {
    const { ado, reply } = mkAdo();
    await createReplyThreadsStage({ ado }).execute(pushedState(), makeCtx(true));
    expect(reply).not.toHaveBeenCalled();
  });
});

describe('pr-comment', () => {
  const state = () => makeState({ prFixInput: FULL_INPUT, rebase: REBASE });

  it('posts renderSuccessComment', async () => {
    const { ado, createPullRequestThread } = fakeAdo(PR);
    await createPrCommentStage({ ado }).execute(state(), makeCtx());
    expect(createPullRequestThread).toHaveBeenCalledTimes(1);
    expect(createPullRequestThread.mock.calls[0]?.[0]).toEqual({
      repositoryName: 'repo',
      pullRequestId: 42,
      content: renderSuccessComment({ pr: PR, rebase: REBASE, skippedVerification: false, keepEnv: false }),
    });
  });

  it('a failing comment post only warns: the branch is already pushed', async () => {
    const { ado, createPullRequestThread } = fakeAdo(PR);
    createPullRequestThread.mockImplementation(async () => { throw new Error('ado down'); });
    const ctx = makeCtx();
    await createPrCommentStage({ ado }).execute(state(), ctx);
    expect(createPullRequestThread).toHaveBeenCalledTimes(1);
    const warn = ctx.logger.warn as ReturnType<typeof mock>;
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ado down'))).toBe(true);
  });

  it('links the environment only when keepEnv', async () => {
    const environment = { envId: 'e1', name: 'wi-42-pr-42', url: 'https://env.example/x', status: 'Running', createdAt: 'now' };
    const withEnv = () => makeState({ prFixInput: FULL_INPUT, rebase: REBASE, environment });
    const contentOf = (m: ReturnType<typeof fakeAdo>) => (m.createPullRequestThread.mock.calls[0]?.[0] as { content: string }).content;

    const deleted = fakeAdo(PR);
    await createPrCommentStage({ ado: deleted.ado }).execute(withEnv(), makeCtx());
    expect(contentOf(deleted)).not.toContain('https://env.example/x');

    const kept = fakeAdo(PR);
    await createPrCommentStage({ ado: kept.ado, keepEnv: true }).execute(withEnv(), makeCtx());
    expect(contentOf(kept)).toContain('https://env.example/x');
  });

  it('marks verification skipped when the config skips build/test', async () => {
    const { ado, createPullRequestThread } = fakeAdo(PR);
    const ctx = makeCtx();
    ctx.config = { ...ctx.config, skipBuildTest: true };
    await createPrCommentStage({ ado }).execute(state(), ctx);
    expect((createPullRequestThread.mock.calls[0]?.[0] as { content: string }).content).toContain('Not verified');
  });

  it('names the pushed sha (renumber commit included) and lists renumbered objects', async () => {
    const { ado, createPullRequestThread } = fakeAdo(PR);
    const renumbered = [{ type: 'codeunit', name: 'P', file: 'app/P.al', app: 'app', oldId: 5, newId: 6 }];
    const s = makeState({
      prFixInput: FULL_INPUT,
      rebase: REBASE,
      renumber: { commit: 'renum99aaaa', renumbered, reserved: [] },
      pushedCommit: 'renum99aaaa',
    });
    await createPrCommentStage({ ado }).execute(s, makeCtx());
    const content = (createPullRequestThread.mock.calls[0]?.[0] as { content: string }).content;
    expect(content).toBe(
      renderSuccessComment({ pr: PR, rebase: REBASE, newHead: 'renum99aaaa', renumbered, skippedVerification: false, keepEnv: false }),
    );
    expect(content).toContain('`renum99`');
    expect(content).toContain('codeunit P: 5 → 6');
  });

  it('posts nothing in a dry run', async () => {
    const { ado, createPullRequestThread } = fakeAdo(PR);
    await createPrCommentStage({ ado }).execute(state(), makeCtx(true));
    expect(createPullRequestThread).not.toHaveBeenCalled();
  });
});
