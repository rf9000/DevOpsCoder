import { describe, expect, test } from 'bun:test';
import { listOpenThreads, resolvePrFixer, wiRunningForPr } from '../../../src/prfix/dashboard/setup.ts';
import type { AdoClient } from '../../../src/sdk/azure-devops-client.ts';
import type { PrFixConfig } from '../../../src/prfix/config.ts';
import type { PipelineState } from '../../../src/types/index.ts';

function prfixWith(app: { dryRun?: boolean; skipBuildTest?: boolean }): PrFixConfig {
  return { app: { dryRun: false, skipBuildTest: false, ...app } } as unknown as PrFixConfig;
}

describe('resolvePrFixer', () => {
  const ok = { dryRun: false, skipBuildTest: false };

  test('available when the config loads and neither flag is set', () => {
    const prfix = prfixWith({});
    expect(resolvePrFixer({}, ok, () => prfix)).toEqual({ prfix, unavailableReason: null });
  });

  test('a config that fails to load makes it unavailable with the error', () => {
    const r = resolvePrFixer({}, ok, () => {
      throw new Error('Invalid configuration:\n  - BOT_GIT_NAME: required for fix-pr');
    });
    expect(r).toEqual({ prfix: null, unavailableReason: 'Invalid configuration:\n  - BOT_GIT_NAME: required for fix-pr' });
  });

  test('a dry run (the watcher --dry-run flag, or a dry-run fix-pr config)', () => {
    expect(resolvePrFixer({}, ok, () => prfixWith({ dryRun: true })).unavailableReason).toBe('DRY_RUN is set');
    expect(resolvePrFixer({}, { ...ok, dryRun: true }, () => prfixWith({})).unavailableReason).toBe('DRY_RUN is set');
  });

  test('SKIP_BUILD_TEST', () => {
    expect(resolvePrFixer({}, ok, () => prfixWith({ skipBuildTest: true })).unavailableReason).toBe(
      'SKIP_BUILD_TEST is set: fix-pr would push an unverified rebase',
    );
  });
});

describe('wiRunningForPr', () => {
  function wi(prId: number | null, extra: Partial<PipelineState> = {}): PipelineState {
    return {
      workItemId: 1,
      slug: 's',
      startedAt: '',
      updatedAt: '',
      currentStage: 'revision-loop',
      history: [],
      outputs: prId === null ? {} : { draftPr: { id: prId, url: '', branch: '', createdAt: '' } },
      ...extra,
    };
  }

  test('true only for a live WI whose draft PR is this PR', () => {
    expect(wiRunningForPr([wi(7)], 7)).toBe(true);
    expect(wiRunningForPr([wi(8), wi(null)], 7)).toBe(false);
    expect(wiRunningForPr([wi(7, { currentStage: null })], 7)).toBe(false);
    expect(wiRunningForPr([wi(7, { cancelled: true })], 7)).toBe(false);
    expect(wiRunningForPr([wi(7, { terminalError: { stage: 'x', message: 'y', at: '' } as PipelineState['terminalError'] })], 7)).toBe(false);
  });
});

describe('listOpenThreads', () => {
  const PAT = 'secret-pat-0123456789';

  test('an ADO error reaches the 502 with the PAT redacted', async () => {
    const ado = {
      listPullRequestThreads: async () => {
        throw new Error(`GET https://x/threads failed: Authorization: ${PAT}`);
      },
    } as unknown as Pick<AdoClient, 'listPullRequestThreads'>;
    const err: unknown = await listOpenThreads(ado, 'repo', 1, PAT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(PAT);
    expect((err as Error).message).toContain('<redacted>');
  });

  test('returns the open threads', async () => {
    const ado = {
      listPullRequestThreads: async () => [
        {
          id: 5, status: 'active', isDeleted: false, filePath: null, line: null,
          comments: [{ id: 1, author: 'A', content: 'x', publishedAt: 't', isText: true, isDeleted: false }],
        },
        { id: 6, status: 'closed', isDeleted: false, filePath: null, line: null, comments: [] },
      ],
    } as unknown as Pick<AdoClient, 'listPullRequestThreads'>;
    const threads = await listOpenThreads(ado, 'repo', 1, PAT);
    expect(threads.map((t) => t.threadId)).toEqual([5]);
  });
});
