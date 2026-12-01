import { describe, expect, test } from 'bun:test';
import { openThreads, resolveChoices } from '../../src/prfix/threads.ts';
import type { PullRequestThread, PullRequestThreadComment } from '../../src/types/index.ts';

function comment(id: number, over: Partial<PullRequestThreadComment> = {}): PullRequestThreadComment {
  return {
    id,
    author: 'Ann',
    content: `comment ${id}`,
    publishedAt: `2026-01-0${id}T10:00:00Z`,
    isText: true,
    isDeleted: false,
    ...over,
  };
}

function thread(id: number, over: Partial<PullRequestThread> = {}): PullRequestThread {
  return {
    id,
    status: 'active',
    isDeleted: false,
    filePath: '/src/a.al',
    line: 10,
    comments: [comment(1)],
    ...over,
  };
}

describe('openThreads', () => {
  test('keeps active and pending text threads only', () => {
    const result = openThreads([
      thread(1),
      thread(2, { status: 'pending' }),
      thread(3, { status: 'fixed' }),
      thread(4, { isDeleted: true }),
      thread(5, { comments: [comment(1, { isText: false })] }),
    ]);
    expect(result.map((t) => t.threadId)).toEqual([1, 2]);
  });

  test('drops deleted comments and sorts oldest first', () => {
    const result = openThreads([
      thread(1, { comments: [comment(5, { publishedAt: '2026-02-01T00:00:00Z' })] }),
      thread(2, {
        comments: [
          comment(1, { isDeleted: true, publishedAt: '2025-12-01T00:00:00Z' }),
          comment(2, { publishedAt: '2026-01-01T00:00:00Z' }),
        ],
      }),
    ]);
    expect(result.map((t) => t.threadId)).toEqual([2, 1]);
    expect(result[0]?.comments).toHaveLength(1);
    expect(result[0]?.firstCommentId).toBe(2);
  });
});

describe('resolveChoices', () => {
  test('snapshots the chosen thread with its instruction', () => {
    const { threads, dropped } = resolveChoices(
      [thread(1), thread(2)],
      [{ threadId: 2, instruction: '  wrap only the HTTP call  ' }, { threadId: 1, instruction: '   ' }],
    );
    expect(dropped).toEqual([]);
    expect(threads.map((t) => t.threadId)).toEqual([2, 1]);
    expect(threads[0]?.instruction).toBe('wrap only the HTTP call');
    expect(threads[1]?.instruction).toBeNull();
    expect(threads[0]?.comments).toEqual([{ author: 'Ann', content: 'comment 1', at: '2026-01-01T10:00:00Z' }]);
    expect(threads[0]?.firstCommentId).toBe(1);
  });

  test('drops a closed thread and an unknown id', () => {
    const { threads, dropped } = resolveChoices(
      [thread(1), thread(9, { status: 'fixed' })],
      [{ threadId: 9 }, { threadId: 404 }, { threadId: 1 }],
    );
    expect(threads.map((t) => t.threadId)).toEqual([1]);
    expect(dropped).toEqual([
      { threadId: 9, reason: 'no longer open (fixed)' },
      { threadId: 404, reason: 'not found' },
    ]);
  });

  test('reports a null status as no status', () => {
    const { dropped } = resolveChoices([thread(3, { status: null })], [{ threadId: 3 }]);
    expect(dropped).toEqual([{ threadId: 3, reason: 'no longer open (no status)' }]);
  });

  test('a thread with no file context keeps null file and line', () => {
    const { threads } = resolveChoices([thread(1, { filePath: null, line: null })], [{ threadId: 1 }]);
    expect(threads[0]?.file).toBeNull();
    expect(threads[0]?.line).toBeNull();
  });

  test('a left-side line is carried as given', () => {
    const { threads } = resolveChoices([thread(1, { line: 42 })], [{ threadId: 1 }]);
    expect(threads[0]?.file).toBe('/src/a.al');
    expect(threads[0]?.line).toBe(42);
  });
});
