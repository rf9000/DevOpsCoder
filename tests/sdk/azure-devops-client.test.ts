import { describe, it, expect, mock, beforeEach } from 'bun:test';
import {
  createAdoClient,
  AzureDevOpsError,
} from '../../src/sdk/azure-devops-client.ts';
import type { AppConfig } from '../../src/types/index.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    orgUrl: 'https://dev.azure.com/my-org',
    project: 'my-project',
    pat: 'test-pat',
    repositoryName: 'test-repo',
    targetRepoPath: '/repos/x',
    worktreeBase: '/repos/.worktrees',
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
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('createAdoClient', () => {
  let calls: { url: string; init?: RequestInit }[];
  let fetchMock: ReturnType<typeof mock>;

  beforeEach(() => {
    calls = [];
  });

  function setupFetch(responses: Response[] | ((url: string, init?: RequestInit) => Response)): typeof globalThis.fetch {
    fetchMock = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === 'string' ? url : url.toString();
      calls.push({ url: u, init });
      if (Array.isArray(responses)) {
        const next = responses.shift();
        if (!next) throw new Error('mock fetch: no more responses queued');
        return next.clone();
      }
      return responses(u, init).clone();
    });
    return fetchMock as unknown as typeof globalThis.fetch;
  }

  describe('getPullRequestStatus', () => {
    it('reads the PR status and maps unknown values to notSet', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, { pullRequestId: 7, status: 'completed' }),
        jsonResponse(200, { pullRequestId: 8, status: 'weird' }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      expect(await client.getPullRequestStatus('My Repo', 7)).toBe('completed');
      expect(calls[0]!.url).toBe(
        'https://dev.azure.com/my-org/my-project/_apis/git/repositories/My%20Repo/pullrequests/7?api-version=7.1',
      );
      expect(await client.getPullRequestStatus('My Repo', 8)).toBe('notSet');
    });
  });

  describe('getPullRequest', () => {
    it('maps the REST payload', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          pullRequestId: 7,
          status: 'active',
          title: 'T',
          description: 'D',
          sourceRefName: 'refs/heads/feat/x',
          targetRefName: 'refs/heads/main',
          lastMergeSourceCommit: { commitId: 'abc' },
          isDraft: true,
          url: 'u',
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      expect(await client.getPullRequest('My Repo', 7)).toEqual({
        id: 7,
        status: 'active',
        title: 'T',
        description: 'D',
        sourceRefName: 'refs/heads/feat/x',
        targetRefName: 'refs/heads/main',
        headCommit: 'abc',
        isDraft: true,
        url: 'u',
      });
      expect(calls[0]!.url).toBe(
        'https://dev.azure.com/my-org/my-project/_apis/git/repositories/My%20Repo/pullrequests/7?api-version=7.1',
      );
    });

    it('updatePullRequest PATCHes only the fields given, and sends nothing for an empty change', async () => {
      const fetchImpl = setupFetch([jsonResponse(200, {}), jsonResponse(200, {})]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.updatePullRequest('My Repo', 7, {});
      expect(calls).toHaveLength(0);
      await client.updatePullRequest('My Repo', 7, { title: 'New' });
      expect(calls[0]!.url).toBe(
        'https://dev.azure.com/my-org/my-project/_apis/git/repositories/My%20Repo/pullrequests/7?api-version=7.1',
      );
      expect(calls[0]!.init?.method).toBe('PATCH');
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ title: 'New' });
      await client.updatePullRequest('My Repo', 7, { title: 'New', description: '' });
      expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ title: 'New', description: '' });
    });

    it('throws when lastMergeSourceCommit is missing', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          pullRequestId: 7,
          status: 'active',
          title: 'T',
          sourceRefName: 'refs/heads/feat/x',
          targetRefName: 'refs/heads/main',
          url: 'u',
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await expect(client.getPullRequest('My Repo', 7)).rejects.toThrow(/lastMergeSourceCommit/);
    });
  });

  describe('listActivePullRequests', () => {
    it('listActivePullRequests maps rows and skips rows without a head', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          value: [
            {
              pullRequestId: 61400,
              title: 'Ponto',
              createdBy: { displayName: 'René' },
              creationDate: '2026-11-01T00:00:00Z',
              sourceRefName: 'refs/heads/f',
              targetRefName: 'refs/heads/main',
              lastMergeSourceCommit: { commitId: 'abc' },
              isDraft: false,
              status: 'active',
            },
            { pullRequestId: 2, lastMergeSourceCommit: {} },
          ],
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const rows = await client.listActivePullRequests('My Repo');
      expect(rows).toEqual([
        {
          id: 61400,
          status: 'active',
          title: 'Ponto',
          sourceRefName: 'refs/heads/f',
          targetRefName: 'refs/heads/main',
          headCommit: 'abc',
          isDraft: false,
          url: 'https://dev.azure.com/my-org/my-project/_git/My%20Repo/pullrequest/61400',
          author: 'René',
          createdAt: '2026-11-01T00:00:00Z',
        },
      ]);
      expect(calls[0]!.url).toContain('searchCriteria.status=active');
      expect(calls[0]!.url).toContain('/_apis/git/repositories/My%20Repo/pullrequests?');
    });
  });

  describe('PR threads', () => {
    it('listPullRequestThreads maps status, context and comments', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          value: [
            {
              id: 7,
              status: 'active',
              isDeleted: false,
              threadContext: { filePath: '/a/B.al', rightFileStart: { line: 42 } },
              comments: [
                {
                  id: 1,
                  author: { displayName: 'kj' },
                  content: 'Use TryFunction',
                  publishedDate: '2026-11-30T10:00:00Z',
                  commentType: 'text',
                },
              ],
            },
            { id: 8, comments: [{ id: 1, commentType: 'system', content: 'voted' }] },
          ],
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const threads = await client.listPullRequestThreads('My Repo', 61400);
      expect(calls[0]!.url.endsWith('/pullRequests/61400/threads?api-version=7.1')).toBe(true);
      expect(threads[0]).toEqual({
        id: 7,
        status: 'active',
        isDeleted: false,
        filePath: '/a/B.al',
        line: 42,
        comments: [
          {
            id: 1,
            author: 'kj',
            content: 'Use TryFunction',
            publishedAt: '2026-11-30T10:00:00Z',
            isText: true,
            isDeleted: false,
          },
        ],
      });
      expect(threads[1]!.status).toBeNull();
      expect(threads[1]!.filePath).toBeNull();
      expect(threads[1]!.line).toBeNull();
      expect(threads[1]!.comments[0]!.isText).toBe(false);
    });

    it('listPullRequestThreads falls back to leftFileStart', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          value: [{ id: 1, threadContext: { filePath: '/x.al', leftFileStart: { line: 3 } }, comments: [] }],
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const threads = await client.listPullRequestThreads('My Repo', 1);
      expect(threads[0]!.line).toBe(3);
    });

    it("replyToPullRequestThread posts to the thread's comments", async () => {
      const fetchImpl = setupFetch([jsonResponse(200, { id: 2 })]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.replyToPullRequestThread({
        repositoryName: 'My Repo',
        pullRequestId: 61400,
        threadId: 7,
        parentCommentId: 1,
        content: 'done',
      });
      expect(calls[0]!.init?.method).toBe('POST');
      expect(calls[0]!.url.endsWith('/pullRequests/61400/threads/7/comments?api-version=7.1')).toBe(true);
      const body = JSON.parse(String(calls[0]!.init?.body)) as Record<string, unknown>;
      expect(body).toEqual({ content: 'done', parentCommentId: 1, commentType: 1 });
      expect('status' in body).toBe(false);
    });
  });

  describe('queryWorkItemsByTag', () => {
    it('POSTs WIQL with the trigger tag and returns work item IDs', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, { workItems: [{ id: 101 }, { id: 102 }] }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const ids = await client.queryWorkItemsByTag('agent implement');
      expect(ids).toEqual([101, 102]);
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.url).toBe(
        'https://dev.azure.com/my-org/my-project/_apis/wit/wiql?api-version=7.1',
      );
      expect(call.init?.method).toBe('POST');
      const body = JSON.parse(call.init?.body as string) as { query: string };
      expect(body.query).toContain("[System.Tags] CONTAINS 'agent implement'");
      expect(body.query).toContain("[System.State] NOT IN");
    });

    it('includes assigned-to filter when configured', async () => {
      const fetchImpl = setupFetch([jsonResponse(200, { workItems: [] })]);
      const client = createAdoClient(
        makeConfig({ assignedToFilter: ['Alice Smith', "O'Brien"] }),
        fetchImpl,
      );
      await client.queryWorkItemsByTag('agent implement');
      const body = JSON.parse(calls[0]!.init?.body as string) as { query: string };
      expect(body.query).toContain("[System.AssignedTo] IN ('Alice Smith', 'O''Brien')");
    });

    it('omits assigned-to filter when list is empty', async () => {
      const fetchImpl = setupFetch([jsonResponse(200, { workItems: [] })]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.queryWorkItemsByTag('agent implement');
      const body = JSON.parse(calls[0]!.init?.body as string) as { query: string };
      expect(body.query).not.toContain('System.AssignedTo');
    });

    it('escapes single quotes in the tag', async () => {
      const fetchImpl = setupFetch([jsonResponse(200, { workItems: [] })]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.queryWorkItemsByTag("agent's tag");
      const body = JSON.parse(calls[0]!.init?.body as string) as { query: string };
      expect(body.query).toContain("agent''s tag");
    });
  });

  describe('getWorkItem', () => {
    it('GETs the work item and returns id + fields', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          id: 101,
          rev: 4,
          fields: { 'System.Title': 'Fix login', 'System.Tags': 'agent implement; bug' },
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const wi = await client.getWorkItem(101);
      expect(wi.id).toBe(101);
      expect(wi.fields['System.Title']).toBe('Fix login');
      expect(calls[0]!.url).toBe(
        'https://dev.azure.com/my-org/_apis/wit/workitems/101?api-version=7.1&$expand=all',
      );
      expect(calls[0]!.init?.method ?? 'GET').toBe('GET');
    });

    it('sends the Basic auth header derived from the PAT', async () => {
      const fetchImpl = setupFetch([jsonResponse(200, { id: 1, fields: {} })]);
      const client = createAdoClient(makeConfig({ pat: 'secret' }), fetchImpl);
      await client.getWorkItem(1);
      const headers = new Headers(calls[0]!.init?.headers);
      const expected = `Basic ${Buffer.from(':secret').toString('base64')}`;
      expect(headers.get('authorization')).toBe(expected);
    });
  });

  describe('removeTagFromWorkItem', () => {
    it('fetches current tags, filters case-insensitively, PATCHes the rest', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          id: 101,
          fields: { 'System.Tags': 'Agent Implement; bug; urgent' },
        }),
        jsonResponse(200, { id: 101, fields: {} }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.removeTagFromWorkItem(101, 'agent implement');
      expect(calls).toHaveLength(2);
      expect(calls[1]!.url).toContain('/_apis/wit/workitems/101?api-version=7.1');
      expect(calls[1]!.init?.method).toBe('PATCH');
      const headers = new Headers(calls[1]!.init?.headers);
      expect(headers.get('content-type')).toBe('application/json-patch+json');
      const patch = JSON.parse(calls[1]!.init?.body as string) as {
        op: string;
        path: string;
        value: string;
      }[];
      expect(patch).toHaveLength(1);
      expect(patch[0]!.op).toBe('replace');
      expect(patch[0]!.path).toBe('/fields/System.Tags');
      expect(patch[0]!.value).toBe('bug; urgent');
    });

    it('is a no-op (no PATCH) when the tag is not present', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, { id: 101, fields: { 'System.Tags': 'bug; urgent' } }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.removeTagFromWorkItem(101, 'agent implement');
      expect(calls).toHaveLength(1);
    });
  });

  describe('addTagToWorkItem', () => {
    it('appends the tag to existing System.Tags', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, { id: 101, fields: { 'System.Tags': 'bug' } }),
        jsonResponse(200, { id: 101, fields: {} }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.addTagToWorkItem(101, 'agent-blocked');
      const patch = JSON.parse(calls[1]!.init?.body as string) as { op: string; value: string }[];
      expect(patch[0]!.op).toBe('replace');
      expect(patch[0]!.value).toBe('bug; agent-blocked');
    });

    it('is a no-op when the tag is already present (case-insensitive)', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, { id: 101, fields: { 'System.Tags': 'BUG; Agent-Blocked' } }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.addTagToWorkItem(101, 'agent-blocked');
      expect(calls).toHaveLength(1);
    });
  });

  describe('addWorkItemComment', () => {
    it('POSTs HTML to the comments endpoint with preview api-version', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(201, { id: 999, text: '<p>hi</p>' }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.addWorkItemComment(101, '<p>hi</p>');
      expect(calls[0]!.url).toBe(
        'https://dev.azure.com/my-org/my-project/_apis/wit/workItems/101/comments?api-version=7.1-preview.3',
      );
      expect(calls[0]!.init?.method).toBe('POST');
      const body = JSON.parse(calls[0]!.init?.body as string) as { text: string };
      expect(body.text).toBe('<p>hi</p>');
    });
  });

  describe('getWorkItemComments', () => {
    it('GETs the comments endpoint and returns the comments array', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, {
          totalCount: 2,
          count: 2,
          comments: [
            { id: 1, text: '<p>first</p>', createdDate: '2026-01-01T00:00:00Z' },
            { id: 2, text: '<p>second</p>', createdDate: '2026-01-02T00:00:00Z' },
          ],
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const comments = await client.getWorkItemComments(101);
      expect(comments).toHaveLength(2);
      expect(comments[0]?.text).toBe('<p>first</p>');
      expect(comments[1]?.id).toBe(2);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(
        'https://dev.azure.com/my-org/my-project/_apis/wit/workItems/101/comments?api-version=7.1-preview.3',
      );
      expect(calls[0]!.init?.method ?? 'GET').toBe('GET');
    });

    it('returns an empty array when the response has no comments field', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(200, { totalCount: 0, count: 0 }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const comments = await client.getWorkItemComments(101);
      expect(comments).toEqual([]);
    });
  });

  describe('createPullRequest', () => {
    it('sends reviewers when given, and omits the field otherwise', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(201, { pullRequestId: 1, url: 'u', sourceRefName: 's', targetRefName: 't' }),
        jsonResponse(201, { pullRequestId: 2, url: 'u', sourceRefName: 's', targetRefName: 't' }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const base = {
        repositoryName: 'test-repo', sourceRefName: 'refs/heads/mutant/pr-1-abc1234',
        targetRefName: 'refs/heads/feature/foo', title: 't', description: 'd', isDraft: false,
      };
      await client.createPullRequest({ ...base, reviewers: [{ id: 'guid-1' }] });
      await client.createPullRequest(base);
      const first = JSON.parse(calls[0]!.init?.body as string) as Record<string, unknown>;
      const second = JSON.parse(calls[1]!.init?.body as string) as Record<string, unknown>;
      expect(first.reviewers).toEqual([{ id: 'guid-1' }]);
      expect('reviewers' in second).toBe(false);
    });

    it('POSTs to the right URL with isDraft: true and returns the PR', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(201, {
          pullRequestId: 42,
          url: 'https://dev.azure.com/my-org/my-project/_apis/git/repositories/test-repo/pullrequests/42',
          sourceRefName: 'refs/heads/agent/wi-101-fix-login',
          targetRefName: 'refs/heads/main',
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      const pr = await client.createPullRequest({
        repositoryName: 'test-repo',
        sourceRefName: 'refs/heads/agent/wi-101-fix-login',
        targetRefName: 'refs/heads/main',
        title: 'Fix login',
        description: 'Fixes the login bug',
        isDraft: true,
      });
      expect(pr.id).toBe(42);
      expect(pr.url).toBe('https://dev.azure.com/my-org/my-project/_apis/git/repositories/test-repo/pullrequests/42');
      expect(pr.sourceRefName).toBe('refs/heads/agent/wi-101-fix-login');
      expect(pr.targetRefName).toBe('refs/heads/main');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(
        'https://dev.azure.com/my-org/my-project/_apis/git/repositories/test-repo/pullrequests?api-version=7.1',
      );
      expect(calls[0]!.init?.method).toBe('POST');
      const body = JSON.parse(calls[0]!.init?.body as string) as {
        sourceRefName: string;
        targetRefName: string;
        title: string;
        description: string;
        isDraft: boolean;
      };
      expect(body.sourceRefName).toBe('refs/heads/agent/wi-101-fix-login');
      expect(body.targetRefName).toBe('refs/heads/main');
      expect(body.title).toBe('Fix login');
      expect(body.description).toBe('Fixes the login bug');
      expect(body.isDraft).toBe(true);
    });

    it('URL-encodes project and repository name', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(201, {
          pullRequestId: 7,
          url: 'https://dev.azure.com/my-org/my%20project/_apis/git/repositories/my%20repo/pullrequests/7',
          sourceRefName: 'refs/heads/agent/wi-1',
          targetRefName: 'refs/heads/main',
        }),
      ]);
      const client = createAdoClient(makeConfig({ project: 'my project' }), fetchImpl);
      await client.createPullRequest({
        repositoryName: 'my repo',
        sourceRefName: 'refs/heads/agent/wi-1',
        targetRefName: 'refs/heads/main',
        title: 'Test',
        description: 'desc',
        isDraft: false,
      });
      expect(calls[0]!.url).toContain('my%20project');
      expect(calls[0]!.url).toContain('my%20repo');
    });

    it('sends body fields as provided (isDraft: false forwarded faithfully)', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(201, {
          pullRequestId: 55,
          url: 'https://dev.azure.com/my-org/my-project/_apis/git/repositories/test-repo/pullrequests/55',
          sourceRefName: 'refs/heads/agent/wi-200',
          targetRefName: 'refs/heads/develop',
        }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.createPullRequest({
        repositoryName: 'test-repo',
        sourceRefName: 'refs/heads/agent/wi-200',
        targetRefName: 'refs/heads/develop',
        title: 'My PR',
        description: 'Details here',
        isDraft: false,
      });
      const body = JSON.parse(calls[0]!.init?.body as string) as {
        sourceRefName: string;
        targetRefName: string;
        title: string;
        description: string;
        isDraft: boolean;
      };
      expect(body).toEqual({
        sourceRefName: 'refs/heads/agent/wi-200',
        targetRefName: 'refs/heads/develop',
        title: 'My PR',
        description: 'Details here',
        isDraft: false,
      });
    });

    it('throws AzureDevOpsError on 4xx', async () => {
      const fetchImpl = setupFetch([
        new Response('Validation Failed', { status: 422 }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      let caught: unknown;
      try {
        await client.createPullRequest({
          repositoryName: 'test-repo',
          sourceRefName: 'refs/heads/agent/wi-999',
          targetRefName: 'refs/heads/main',
          title: 'Bad PR',
          description: '',
          isDraft: true,
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AzureDevOpsError);
      expect((caught as AzureDevOpsError).statusCode).toBe(422);
      expect((caught as AzureDevOpsError).message).toContain('Validation Failed');
    });
  });

  describe('createPullRequest workItemRefs', () => {
    it('createPullRequest sends workItemRefs when workItemId is provided', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(201, { pullRequestId: 7, url: 'https://x/pr/7', sourceRefName: 's', targetRefName: 't' }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.createPullRequest({
        repositoryName: 'r', sourceRefName: 'refs/heads/b', targetRefName: 'refs/heads/main',
        title: 'T', description: 'D', isDraft: true, workItemId: 101,
      });
      const body = JSON.parse(calls[0]!.init?.body as string) as Record<string, unknown>;
      expect(body.workItemRefs).toEqual([{ id: '101' }]);
    });

    it('createPullRequest omits workItemRefs when workItemId is absent', async () => {
      const fetchImpl = setupFetch([
        jsonResponse(201, { pullRequestId: 8, url: 'https://x/pr/8', sourceRefName: 's', targetRefName: 't' }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.createPullRequest({
        repositoryName: 'r', sourceRefName: 'refs/heads/b', targetRefName: 'refs/heads/main',
        title: 'T', description: 'D', isDraft: true,
      });
      const body = JSON.parse(calls[0]!.init?.body as string) as Record<string, unknown>;
      expect('workItemRefs' in body).toBe(false);
    });
  });

  describe('signal forwarding', () => {
    it('forwards opts.signal to the underlying fetch call', async () => {
      const controller = new AbortController();
      const fetchImpl = setupFetch([
        jsonResponse(201, { id: 999, text: '<p>hi</p>' }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      await client.addWorkItemComment(101, '<p>hi</p>', { signal: controller.signal });
      expect(calls[0]!.init?.signal).toBe(controller.signal);
    });

    it('rejects with AbortError when signal is pre-aborted before the first fetch', async () => {
      const controller = new AbortController();
      controller.abort();
      const fetchImpl = setupFetch((_url, init) => {
        if (init?.signal?.aborted) {
          throw new DOMException('aborted', 'AbortError');
        }
        return jsonResponse(200, { id: 101, fields: {} });
      });
      const client = createAdoClient(makeConfig(), fetchImpl);
      let caught: unknown;
      try {
        await client.getWorkItem(101, { signal: controller.signal });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();
      const err = caught as { name?: string; message?: string };
      expect(err.name).toBe('AbortError');
    });
  });

  describe('error + retry behaviour', () => {
    it('throws AzureDevOpsError with statusCode on 4xx', async () => {
      const fetchImpl = setupFetch([
        new Response('unauthorized', { status: 401 }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl);
      let caught: unknown;
      try {
        await client.getWorkItem(101);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AzureDevOpsError);
      expect((caught as AzureDevOpsError).statusCode).toBe(401);
    });

    it('retries 5xx responses up to 3 times then surfaces the last error', async () => {
      const fetchImpl = setupFetch([
        new Response('boom', { status: 500 }),
        new Response('boom', { status: 502 }),
        new Response('boom', { status: 503 }),
        new Response('boom', { status: 504 }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl, [0, 0, 0]);
      let caught: unknown;
      try {
        await client.getWorkItem(101);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AzureDevOpsError);
      expect((caught as AzureDevOpsError).statusCode).toBe(504);
      expect(calls).toHaveLength(4);
    });

    it('recovers when a transient 5xx is followed by a 2xx', async () => {
      const fetchImpl = setupFetch([
        new Response('boom', { status: 503 }),
        jsonResponse(200, { id: 101, fields: { 'System.Title': 'ok' } }),
      ]);
      const client = createAdoClient(makeConfig(), fetchImpl, [0, 0, 0]);
      const wi = await client.getWorkItem(101);
      expect(wi.fields['System.Title']).toBe('ok');
      expect(calls).toHaveLength(2);
    });

    function resetOnce(ok: Response): typeof globalThis.fetch {
      let n = 0;
      return (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (n++ === 0) throw Object.assign(new Error('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' });
        return ok.clone();
      }) as unknown as typeof globalThis.fetch;
    }

    it('repeats a read whose connection was reset', async () => {
      const client = createAdoClient(makeConfig(), resetOnce(jsonResponse(200, { workItems: [{ id: 7 }] })), [0, 0, 0]);
      expect(await client.queryWorkItemsByTag('agent implement')).toEqual([7]);
      expect(calls).toHaveLength(2);
    });

    it('does not repeat a write whose connection was reset', async () => {
      const client = createAdoClient(makeConfig(), resetOnce(jsonResponse(200, {})), [0, 0, 0]);
      await expect(client.addWorkItemComment(101, '<p>hi</p>')).rejects.toThrow('closed unexpectedly');
      expect(calls).toHaveLength(1);
    });
  });
});
