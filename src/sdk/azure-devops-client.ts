import type {
  ActivePullRequest,
  AppConfig,
  CreatePullRequestArgs,
  CreatePullRequestThreadArgs,
  PullRequest,
  PullRequestDetails,
  PullRequestStatus,
  PullRequestThread,
  ReplyToPullRequestThreadArgs,
  WiqlQueryResponse,
  WorkItem,
  WorkItemComment,
  WorkItemUpdate,
} from '../types/index.ts';

export class AzureDevOpsError extends Error {
  override readonly name = 'AzureDevOpsError';
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface AdoClient {
  queryWorkItemsByTag(tag: string, opts?: { signal?: AbortSignal }): Promise<number[]>;
  getWorkItem(workItemId: number, opts?: { signal?: AbortSignal }): Promise<WorkItem>;
  getWorkItemComments(workItemId: number, opts?: { signal?: AbortSignal }): Promise<WorkItemComment[]>;
  getWorkItemUpdates(workItemId: number, opts?: { signal?: AbortSignal }): Promise<WorkItemUpdate[]>;
  addTagToWorkItem(workItemId: number, tag: string, opts?: { signal?: AbortSignal }): Promise<void>;
  removeTagFromWorkItem(workItemId: number, tag: string, opts?: { signal?: AbortSignal }): Promise<void>;
  addWorkItemComment(workItemId: number, html: string, opts?: { signal?: AbortSignal }): Promise<void>;
  createPullRequest(args: CreatePullRequestArgs, opts?: { signal?: AbortSignal }): Promise<PullRequest>;
  createPullRequestThread(
    args: CreatePullRequestThreadArgs,
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
  /** Every comment thread of a pull request, system threads included. */
  listPullRequestThreads(
    repositoryName: string,
    pullRequestId: number,
    opts?: { signal?: AbortSignal },
  ): Promise<PullRequestThread[]>;
  /** Adds a reply under `parentCommentId`; leaves the thread status alone. */
  replyToPullRequestThread(
    args: ReplyToPullRequestThreadArgs,
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
  /** `status` of one pull request: active, completed or abandoned. */
  getPullRequestStatus(
    repositoryName: string,
    pullRequestId: number,
    opts?: { signal?: AbortSignal },
  ): Promise<PullRequestStatus>;
  /** Source/target refs, head commit and draft flag of one pull request. */
  getPullRequest(
    repositoryName: string,
    pullRequestId: number,
    opts?: { signal?: AbortSignal },
  ): Promise<PullRequestDetails>;
  /** Active pull requests of a repository (at most 200); `url` is the web URL. */
  listActivePullRequests(
    repositoryName: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ActivePullRequest[]>;
}

/**
 * The one write to a pull request's own text. Kept off `AdoClient` so that
 * only the code that is meant to rewrite a title or description can: fix-pr's
 * `update-description` stage, after the admin approved the new text.
 */
export interface PullRequestUpdater {
  /** Replaces the title and/or the description of one pull request. */
  updatePullRequest(
    repositoryName: string,
    pullRequestId: number,
    change: { title?: string; description?: string },
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
}

const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000];

function normalizePrStatus(status: string | undefined): PullRequestStatus {
  return status === 'active' || status === 'completed' || status === 'abandoned' ? status : 'notSet';
}

function authHeader(pat: string): string {
  return `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;
}

function escapeWiql(s: string): string {
  return s.replace(/'/g, "''");
}

function splitTags(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(';')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function joinTags(tags: string[]): string {
  return tags.join('; ');
}

function hasTagCi(tags: string[], needle: string): boolean {
  const n = needle.toLowerCase();
  return tags.some((t) => t.toLowerCase() === n);
}

export function createAdoClient(
  config: AppConfig,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
  retryDelaysMs: number[] = DEFAULT_RETRY_DELAYS_MS,
): AdoClient & PullRequestUpdater {
  async function adoFetch(path: string, init?: RequestInit): Promise<Response> {
    const url = `${config.orgUrl}${path}`;
    const headers = new Headers(init?.headers ?? {});
    headers.set('Authorization', authHeader(config.pat));
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    headers.set('Accept', 'application/json');
    return fetchImpl(url, { ...init, headers });
  }

  function delayOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        },
        { once: true },
      );
    });
  }

  async function adoFetchWithRetry<T>(
    path: string,
    init?: RequestInit,
    opts: { read?: boolean } = {},
  ): Promise<T> {
    // A dropped connection (ECONNRESET, a DNS blip) throws out of fetch instead
    // of answering. Only a read is repeated then: the request may have reached
    // the server, and a second POST could add a second comment or PR. `read`
    // marks a POST that changes nothing (WIQL).
    const method = (init?.method ?? 'GET').toUpperCase();
    const retryNetworkError = opts.read === true || method === 'GET';
    // init?.signal is `AbortSignal | null | undefined` (RequestInit types signal
    // as `AbortSignal | null`); coerce the null case to undefined for downstream
    // helpers that expect `AbortSignal | undefined`.
    const signal = init?.signal ?? undefined;
    const attempts = retryDelaysMs.length + 1;
    let lastErr: AzureDevOpsError | null = null;
    for (let i = 0; i < attempts; i++) {
      let response: Response;
      try {
        response = await adoFetch(path, init);
      } catch (err) {
        const delayMs = retryDelaysMs[i];
        const aborted = signal?.aborted || (err instanceof Error && err.name === 'AbortError');
        if (aborted || !retryNetworkError || i >= attempts - 1 || delayMs === undefined) throw err;
        await delayOrAbort(delayMs, signal);
        continue;
      }
      if (response.ok) {
        if (response.status === 204) return undefined as T;
        return (await response.json()) as T;
      }
      const text = await response.text();
      lastErr = new AzureDevOpsError(
        `ADO ${init?.method ?? 'GET'} ${path} failed (${response.status}): ${text}`,
        response.status,
      );
      if (response.status < 500 || response.status >= 600) throw lastErr;
      const delayMs = retryDelaysMs[i];
      if (i < attempts - 1 && delayMs !== undefined) {
        await delayOrAbort(delayMs, signal);
      }
    }
    throw lastErr!;
  }

  async function fetchWorkItem(workItemId: number, signal?: AbortSignal): Promise<WorkItem> {
    return adoFetchWithRetry<WorkItem>(
      `/_apis/wit/workitems/${workItemId}?api-version=7.1&$expand=all`,
      signal !== undefined ? { signal } : undefined,
    );
  }

  async function patchTags(workItemId: number, tags: string[], signal?: AbortSignal): Promise<void> {
    await adoFetchWithRetry(
      `/_apis/wit/workitems/${workItemId}?api-version=7.1`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json-patch+json' },
        body: JSON.stringify([
          { op: 'replace', path: '/fields/System.Tags', value: joinTags(tags) },
        ]),
        signal,
      },
    );
  }

  return {
    async queryWorkItemsByTag(tag: string, opts: { signal?: AbortSignal } = {}): Promise<number[]> {
      const tagLit = `'${escapeWiql(tag)}'`;
      const filterClause =
        config.assignedToFilter.length > 0
          ? ` AND [System.AssignedTo] IN (${config.assignedToFilter
              .map((n) => `'${escapeWiql(n)}'`)
              .join(', ')})`
          : '';
      const query = [
        'SELECT [System.Id] FROM WorkItems',
        `WHERE [System.Tags] CONTAINS ${tagLit}`,
        `  AND [System.State] NOT IN ('Resolved', 'Closed', 'Removed')${filterClause}`,
      ].join('\n');
      const result = await adoFetchWithRetry<WiqlQueryResponse>(
        `/${encodeURIComponent(config.project)}/_apis/wit/wiql?api-version=7.1`,
        { method: 'POST', body: JSON.stringify({ query }), signal: opts.signal },
        { read: true },
      );
      return result.workItems.map((w) => w.id);
    },

    async getWorkItem(workItemId: number, opts: { signal?: AbortSignal } = {}): Promise<WorkItem> {
      return fetchWorkItem(workItemId, opts.signal);
    },

    async getWorkItemComments(workItemId: number, opts: { signal?: AbortSignal } = {}): Promise<WorkItemComment[]> {
      const response = await adoFetchWithRetry<{ comments?: WorkItemComment[] }>(
        `/${encodeURIComponent(config.project)}/_apis/wit/workItems/${workItemId}/comments?api-version=7.1-preview.3`,
        { signal: opts.signal },
      );
      return response.comments ?? [];
    },

    async getWorkItemUpdates(workItemId: number, opts: { signal?: AbortSignal } = {}): Promise<WorkItemUpdate[]> {
      const response = await adoFetchWithRetry<{ value?: WorkItemUpdate[] }>(
        `/_apis/wit/workItems/${workItemId}/updates?api-version=7.1`,
        opts.signal !== undefined ? { signal: opts.signal } : undefined,
      );
      return response.value ?? [];
    },

    async addTagToWorkItem(workItemId: number, tag: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
      const wi = await fetchWorkItem(workItemId, opts.signal);
      const tags = splitTags(wi.fields['System.Tags']);
      if (hasTagCi(tags, tag)) return;
      tags.push(tag);
      await patchTags(workItemId, tags, opts.signal);
    },

    async removeTagFromWorkItem(workItemId: number, tag: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
      const wi = await fetchWorkItem(workItemId, opts.signal);
      const tags = splitTags(wi.fields['System.Tags']);
      if (!hasTagCi(tags, tag)) return;
      const n = tag.toLowerCase();
      const updated = tags.filter((t) => t.toLowerCase() !== n);
      await patchTags(workItemId, updated, opts.signal);
    },

    async addWorkItemComment(workItemId: number, html: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
      await adoFetchWithRetry(
        `/${encodeURIComponent(config.project)}/_apis/wit/workItems/${workItemId}/comments?api-version=7.1-preview.3`,
        { method: 'POST', body: JSON.stringify({ text: html }), signal: opts.signal },
      );
    },

    async createPullRequest(args: CreatePullRequestArgs, opts: { signal?: AbortSignal } = {}): Promise<PullRequest> {
      const response = await adoFetchWithRetry<{
        pullRequestId: number;
        url: string;
        sourceRefName: string;
        targetRefName: string;
      }>(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(args.repositoryName)}/pullrequests?api-version=7.1`,
        {
          method: 'POST',
          body: JSON.stringify({
            sourceRefName: args.sourceRefName,
            targetRefName: args.targetRefName,
            title: args.title,
            description: args.description,
            isDraft: args.isDraft,
            ...(args.reviewers && args.reviewers.length > 0 ? { reviewers: args.reviewers } : {}),
            ...(args.workItemId !== undefined
              ? { workItemRefs: [{ id: String(args.workItemId) }] }
              : {}),
          }),
          signal: opts.signal,
        },
      );
      return {
        id: response.pullRequestId,
        url: response.url,
        sourceRefName: response.sourceRefName,
        targetRefName: response.targetRefName,
      };
    },

    async createPullRequestThread(
      args: CreatePullRequestThreadArgs,
      opts: { signal?: AbortSignal } = {},
    ): Promise<void> {
      await adoFetchWithRetry(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(args.repositoryName)}/pullRequests/${args.pullRequestId}/threads?api-version=7.1`,
        {
          method: 'POST',
          body: JSON.stringify({
            // commentType 1 = text. status 4 = closed: this is a notification,
            // not a review point, and an active thread would trip a "all
            // comments resolved" completion policy.
            comments: [{ parentCommentId: 0, content: args.content, commentType: 1 }],
            status: 4,
          }),
          signal: opts.signal,
        },
      );
    },

    async listPullRequestThreads(
      repositoryName: string,
      pullRequestId: number,
      opts: { signal?: AbortSignal } = {},
    ): Promise<PullRequestThread[]> {
      const response = await adoFetchWithRetry<{
        value?: {
          id: number;
          status?: string;
          isDeleted?: boolean;
          threadContext?: {
            filePath?: string;
            rightFileStart?: { line?: number };
            leftFileStart?: { line?: number };
          } | null;
          comments?: {
            id: number;
            author?: { displayName?: string };
            content?: string;
            publishedDate?: string;
            commentType?: string | number;
            isDeleted?: boolean;
          }[];
        }[];
      }>(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(repositoryName)}/pullRequests/${pullRequestId}/threads?api-version=7.1`,
        opts.signal !== undefined ? { signal: opts.signal } : undefined,
      );
      return (response.value ?? []).map((t) => ({
        id: t.id,
        status: t.status ?? null,
        isDeleted: t.isDeleted ?? false,
        filePath: t.threadContext?.filePath ?? null,
        line: t.threadContext?.rightFileStart?.line ?? t.threadContext?.leftFileStart?.line ?? null,
        comments: (t.comments ?? []).map((c) => ({
          id: c.id,
          author: c.author?.displayName ?? '',
          content: c.content ?? '',
          publishedAt: c.publishedDate ?? '',
          isText: c.commentType === 'text' || c.commentType === 1,
          isDeleted: c.isDeleted ?? false,
        })),
      }));
    },

    async replyToPullRequestThread(
      args: ReplyToPullRequestThreadArgs,
      opts: { signal?: AbortSignal } = {},
    ): Promise<void> {
      await adoFetchWithRetry(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(args.repositoryName)}/pullRequests/${args.pullRequestId}/threads/${args.threadId}/comments?api-version=7.1`,
        {
          method: 'POST',
          // commentType 1 = text. No status: the reviewer resolves the thread.
          body: JSON.stringify({
            content: args.content,
            parentCommentId: args.parentCommentId,
            commentType: 1,
          }),
          signal: opts.signal,
        },
      );
    },

    async getPullRequestStatus(
      repositoryName: string,
      pullRequestId: number,
      opts: { signal?: AbortSignal } = {},
    ): Promise<PullRequestStatus> {
      const response = await adoFetchWithRetry<{ status?: string }>(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(repositoryName)}/pullrequests/${pullRequestId}?api-version=7.1`,
        opts.signal !== undefined ? { signal: opts.signal } : undefined,
      );
      const status = response.status;
      return normalizePrStatus(status);
    },

    async getPullRequest(
      repositoryName: string,
      pullRequestId: number,
      opts: { signal?: AbortSignal } = {},
    ): Promise<PullRequestDetails> {
      const r = await adoFetchWithRetry<{
        pullRequestId?: number;
        status?: string;
        title?: string;
        description?: string;
        sourceRefName?: string;
        targetRefName?: string;
        lastMergeSourceCommit?: { commitId?: string };
        isDraft?: boolean;
        url?: string;
      }>(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(repositoryName)}/pullrequests/${pullRequestId}?api-version=7.1`,
        opts.signal !== undefined ? { signal: opts.signal } : undefined,
      );
      const headCommit = r.lastMergeSourceCommit?.commitId;
      if (!headCommit) {
        throw new Error(`PR ${pullRequestId}: response has no lastMergeSourceCommit`);
      }
      return {
        id: r.pullRequestId ?? pullRequestId,
        status: normalizePrStatus(r.status),
        title: r.title ?? '',
        description: r.description ?? '',
        sourceRefName: r.sourceRefName ?? '',
        targetRefName: r.targetRefName ?? '',
        headCommit,
        isDraft: r.isDraft ?? false,
        url: r.url ?? '',
      };
    },

    async updatePullRequest(
      repositoryName: string,
      pullRequestId: number,
      change: { title?: string; description?: string },
      opts: { signal?: AbortSignal } = {},
    ): Promise<void> {
      if (change.title === undefined && change.description === undefined) return;
      await adoFetchWithRetry<unknown>(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(repositoryName)}/pullrequests/${pullRequestId}?api-version=7.1`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            ...(change.title !== undefined ? { title: change.title } : {}),
            ...(change.description !== undefined ? { description: change.description } : {}),
          }),
          signal: opts.signal,
        },
      );
    },

    async listActivePullRequests(
      repositoryName: string,
      opts: { signal?: AbortSignal } = {},
    ): Promise<ActivePullRequest[]> {
      const response = await adoFetchWithRetry<{
        value?: {
          pullRequestId?: number;
          status?: string;
          title?: string;
          createdBy?: { displayName?: string };
          creationDate?: string;
          sourceRefName?: string;
          targetRefName?: string;
          lastMergeSourceCommit?: { commitId?: string };
          isDraft?: boolean;
        }[];
      }>(
        `/${encodeURIComponent(config.project)}/_apis/git/repositories/${encodeURIComponent(repositoryName)}/pullrequests?searchCriteria.status=active&$top=200&api-version=7.1`,
        opts.signal !== undefined ? { signal: opts.signal } : undefined,
      );
      const rows: ActivePullRequest[] = [];
      for (const r of response.value ?? []) {
        const headCommit = r.lastMergeSourceCommit?.commitId;
        if (!headCommit || r.pullRequestId === undefined) continue;
        rows.push({
          id: r.pullRequestId,
          status: normalizePrStatus(r.status),
          title: r.title ?? '',
          sourceRefName: r.sourceRefName ?? '',
          targetRefName: r.targetRefName ?? '',
          headCommit,
          isDraft: r.isDraft ?? false,
          url: `${config.orgUrl}/${encodeURIComponent(config.project)}/_git/${encodeURIComponent(repositoryName)}/pullrequest/${r.pullRequestId}`,
          author: r.createdBy?.displayName ?? '',
          createdAt: r.creationDate ?? '',
        });
      }
      return rows;
    },
  };
}
