import type { PullRequestThread } from '../types/index.ts';
import type { DroppedThread, ThreadChoice, ThreadComment, ThreadSnapshot } from './types.ts';

export interface OpenThread {
  threadId: number;
  file: string | null;
  line: number | null;
  status: string;
  firstCommentId: number;
  comments: ThreadComment[];
}

interface OpenEntry {
  thread: OpenThread;
  firstPublishedAt: string;
}

function toOpen(thread: PullRequestThread): OpenEntry | null {
  if (thread.isDeleted) return null;
  if (thread.status !== 'active' && thread.status !== 'pending') return null;
  const texts = thread.comments.filter((c) => c.isText && !c.isDeleted);
  const first = texts[0];
  if (!first) return null;
  return {
    firstPublishedAt: first.publishedAt,
    thread: {
      threadId: thread.id,
      file: thread.filePath,
      line: thread.line,
      status: thread.status,
      firstCommentId: first.id,
      comments: texts.map((c) => ({ author: c.author, content: c.content, at: c.publishedAt })),
    },
  };
}

/** Active or pending threads that still hold a live text comment, oldest first. */
export function openThreads(threads: PullRequestThread[]): OpenThread[] {
  return threads
    .map(toOpen)
    .filter((e): e is OpenEntry => e !== null)
    .sort((a, b) => a.firstPublishedAt.localeCompare(b.firstPublishedAt))
    .map((e) => e.thread);
}

/** Turns the admin's choices into snapshots, in choice order; unusable choices are reported as dropped. */
export function resolveChoices(
  threads: PullRequestThread[],
  choices: ThreadChoice[],
): { threads: ThreadSnapshot[]; dropped: DroppedThread[] } {
  const snapshots: ThreadSnapshot[] = [];
  const dropped: DroppedThread[] = [];
  for (const choice of choices) {
    const raw = threads.find((t) => t.id === choice.threadId);
    if (!raw) {
      dropped.push({ threadId: choice.threadId, reason: 'not found' });
      continue;
    }
    const open = toOpen(raw);
    if (!open) {
      dropped.push({ threadId: choice.threadId, reason: `no longer open (${raw.status ?? 'no status'})` });
      continue;
    }
    snapshots.push({
      threadId: open.thread.threadId,
      file: open.thread.file,
      line: open.thread.line,
      firstCommentId: open.thread.firstCommentId,
      comments: open.thread.comments,
      instruction: choice.instruction?.trim() || null,
    });
  }
  return { threads: snapshots, dropped };
}
