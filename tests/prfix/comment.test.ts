import { describe, it, expect } from 'bun:test';
import {
  renderCommentFixSection,
  renderFailureComment,
  renderSuccessComment,
  renderThreadReply,
} from '../../src/prfix/comment.ts';
import type { CommentFixOutput, PrFixOutcome, RebaseOutput } from '../../src/prfix/types.ts';
import type { PullRequestDetails, VerificationOutput } from '../../src/types/index.ts';

const pr: PullRequestDetails = {
  id: 42,
  status: 'active',
  title: 'My PR',
  sourceRefName: 'refs/heads/feature/x',
  targetRefName: 'refs/heads/main',
  headCommit: 'aaaaaaa1111111',
  isDraft: false,
  url: 'https://example/pr/42',
};

const clean: RebaseOutput = {
  preRebaseSha: 'aaaaaaa1111111',
  targetSha: 'bbbbbbb2222222',
  newHeadSha: 'ccccccc3333333',
  commitsReplayed: 3,
  conflicts: [],
};

const conflicted: RebaseOutput = {
  ...clean,
  conflicts: [
    {
      commit: 'd1d1d1d1d1d1',
      subject: 'Add retry',
      files: ['app/A.al', 'app/B.al'],
      summary: 's',
      resolutions: [{ path: 'app/A.al', resolution: 'kept both sides' }],
    },
  ],
};

const verified: VerificationOutput = { attempts: 0, compiled: true, deploy: [], testRuns: [], passed: true };

describe('renderSuccessComment', () => {
  it('has the headline with short target sha and old to new shas', () => {
    const c = renderSuccessComment({ pr, rebase: clean, verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).toContain('Rebased onto main @ bbbbbbb');
    expect(c).toContain('`aaaaaaa` → `ccccccc`');
    expect(c).toContain('3 commits replayed');
  });

  it('lists every conflicted file, with the resolution when present', () => {
    const c = renderSuccessComment({ pr, rebase: conflicted, verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).toContain('d1d1d1d');
    expect(c).toContain('Add retry');
    expect(c).toContain('app/A.al');
    expect(c).toContain('kept both sides');
    expect(c).toContain('app/B.al');
  });

  it('says "no conflicts" when there were none', () => {
    const c = renderSuccessComment({ pr, rebase: clean, verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).toContain('no conflicts');
  });

  it('says "Not verified" when verification was skipped', () => {
    const c = renderSuccessComment({ pr, rebase: clean, skippedVerification: true, keepEnv: false });
    expect(c).toContain('**Not verified** (SKIP_BUILD_TEST)');
  });

  const environment = { envId: 'e1', name: 'wi-1', url: 'https://env.example/x', status: 'Running', createdAt: 'now' };

  it('reports a verification result and the environment URL when the environment is kept', () => {
    const c = renderSuccessComment({
      pr,
      rebase: clean,
      verification: verified,
      environment,
      skippedVerification: false,
      keepEnv: true,
    });
    expect(c).toContain('https://env.example/x');
    expect(c).toMatch(/passed/i);
  });

  it('does not link the environment when it is deleted after the run (no --keep-env)', () => {
    const c = renderSuccessComment({
      pr,
      rebase: clean,
      verification: verified,
      environment,
      skippedVerification: false,
      keepEnv: false,
    });
    expect(c).not.toContain('https://env.example/x');
    expect(c).toMatch(/passed/i);
  });

  it('says "1 commit replayed" for a single commit', () => {
    const c = renderSuccessComment({ pr, rebase: { ...clean, commitsReplayed: 1 }, verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).toContain('1 commit replayed');
    expect(c).not.toContain('1 commits');
  });

  it('collapses multi-line subjects and resolutions to one line', () => {
    const rebase: RebaseOutput = {
      ...clean,
      conflicts: [
        {
          commit: 'd1d1d1d1d1d1',
          subject: 'Add retry\n\n## injected heading',
          files: ['app/A.al'],
          summary: 's',
          resolutions: [{ path: 'app/A.al', resolution: 'kept both\r\n- injected bullet' }],
        },
      ],
    };
    const c = renderSuccessComment({ pr, rebase, verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).toContain('Add retry ## injected heading');
    expect(c).toContain('kept both - injected bullet');
    expect(c).not.toMatch(/^## injected heading/m);
    expect(c).not.toMatch(/^- injected bullet/m);
  });

  it('names the source branch without refs/heads/ in the reset instructions', () => {
    const c = renderSuccessComment({ pr, rebase: clean, verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).toContain('git fetch && git reset --hard origin/feature/x');
    expect(c).toContain('git pull --rebase');
    expect(c).not.toContain('refs/heads/');
  });
});

describe('renderFailureComment', () => {
  const outcome: PrFixOutcome = {
    ok: false,
    status: 'unresolved-conflict',
    pullRequestId: 42,
    oldHead: 'aaaaaaa1111111',
    newHead: null,
    conflicts: [],
    renumbered: [],
    costUsd: 1,
    error: 'unresolved conflict in commit abc: app/A.al',
  };

  it('says the branch was not changed and carries the status and error', () => {
    const c = renderFailureComment({ pr, outcome });
    expect(c).toContain('not changed');
    expect(c).toContain('unresolved-conflict');
    expect(c).toContain('unresolved conflict in commit abc: app/A.al');
  });

  it('says the rebase succeeded locally but verification failed, and nothing was pushed', () => {
    const c = renderFailureComment({ pr, outcome: { ...outcome, status: 'verification-failed', error: '2 tests failed' } });
    expect(c).not.toContain('Could not rebase');
    expect(c).toContain('Rebased onto main locally, but verification failed');
    expect(c).toContain('Nothing was pushed');
  });

  it('explains a merge-commit refusal', () => {
    const c = renderFailureComment({
      pr,
      outcome: { ...outcome, status: 'merge-commits', error: 'branch contains 2 merge commits; rebase it manually' },
    });
    expect(c).toContain('merge-commits');
    expect(c).toContain('branch contains 2 merge commits; rebase it manually');
    expect(c).toContain('not changed');
  });

  it('collapses the error to one line and truncates it to 2000 characters', () => {
    const long = `first line\nsecond line\n${'x'.repeat(5000)}`;
    const c = renderFailureComment({ pr, outcome: { ...outcome, error: long } });
    expect(c).toContain('first line second line');
    const errorLine = c.split('\n').find((l) => l.startsWith('first line'))!;
    expect(errorLine.length).toBeLessThanOrEqual(2000);
  });

  it('lists conflicted files', () => {
    const c = renderFailureComment({ pr, outcome: { ...outcome, conflicts: conflicted.conflicts } });
    expect(c).toContain('app/A.al');
    expect(c).toContain('app/B.al');
  });

  it('lists the AL error lines of a verification failure in a fenced block', () => {
    const c = renderFailureComment({
      pr,
      outcome: {
        ...outcome,
        status: 'verification-failed',
        error:
          'verification failed after 0 fix attempt(s): compile failed\n' +
          "Feature Management\\PontoFeature.Codeunit.al(1,10): error AL0264: The object 'X' with ID 72918753 is already declared\n" +
          'Export\\Hash.Codeunit.al(2,5): error AL0264: Another',
      },
    });
    expect(c).toContain('verification failed after 0 fix attempt(s): compile failed');
    expect(c).toContain(
      "```\nFeature Management\\PontoFeature.Codeunit.al(1,10): error AL0264: The object 'X' with ID 72918753 is already declared\nExport\\Hash.Codeunit.al(2,5): error AL0264: Another\n```",
    );
    // The message line does not repeat the AL lines.
    expect(c.split('\n').filter((l) => l.includes('Export\\Hash.Codeunit.al')).length).toBe(1);
  });

  it('an analyzer error line (AA0210) goes in the fenced block too', () => {
    const aa =
      'General\\Codeunits\\NoSeriesIntegrity.Codeunit.al(61,9): error AA0210: The table Gen. Journal Line does not contain a key with the field Check Printed.';
    const c = renderFailureComment({
      pr,
      outcome: { ...outcome, status: 'verification-failed', error: `verification failed: compile failed\n${aa}` },
    });
    expect(c).toContain(`\`\`\`\n${aa}\n\`\`\``);
  });

  it('id-collision: names the manual fix and lists each group with its members', () => {
    const c = renderFailureComment({
      pr,
      outcome: { ...outcome, status: 'id-collision', error: 'codeunit 5 collides' },
      collisions: [
        {
          app: 'base-application',
          type: 'codeunit',
          id: 72918753,
          members: [
            { type: 'codeunit', id: 72918753, name: 'A', file: 'base-application/A.Codeunit.al', app: 'base-application' },
            { type: 'codeunit', id: 72918753, name: 'B', file: 'base-application/B.Codeunit.al', app: 'base-application' },
          ],
        },
      ],
    });
    expect(c).toContain('## Object ID collision needs a manual fix');
    expect(c).not.toContain('Could not rebase');
    expect(c).toContain('id-collision');
    expect(c).toContain('codeunit 5 collides');
    expect(c).toContain('`base-application`: codeunit 72918753');
    expect(c).toContain('- `base-application/A.Codeunit.al`');
    expect(c).toContain('- `base-application/B.Codeunit.al`');
  });
});

describe('renderSuccessComment renumber section', () => {
  it('lists renumbered objects and uses the given new head', () => {
    const c = renderSuccessComment({
      pr,
      rebase: clean,
      newHead: 'ddddddd4444444',
      renumbered: [
        { type: 'codeunit', name: 'CTS-CB Ponto Feature', file: 'base-application/P.al', app: 'base-application', oldId: 72918753, newId: 72918790 },
      ],
      verification: verified,
      skippedVerification: false,
      keepEnv: false,
    });
    expect(c).toContain('### Renumbered object IDs');
    expect(c).toContain('codeunit CTS-CB Ponto Feature: 72918753 → 72918790');
    expect(c).toContain('`aaaaaaa` → `ddddddd`');
  });

  it('has no renumber section when nothing was renumbered', () => {
    const c = renderSuccessComment({ pr, rebase: clean, renumbered: [], verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).not.toContain('Renumbered');
  });
});

function cfix(over: Partial<CommentFixOutput> = {}): CommentFixOutput {
  return {
    rebase: false,
    startHead: 'start11111111',
    headBeforeFix: '',
    headSha: 'newhead2222222',
    threads: [
      { threadId: 7, file: '/a.al', line: 3, firstCommentId: 1, comments: [], instruction: null },
      { threadId: 8, file: null, line: null, firstCommentId: 2, comments: [], instruction: null },
    ],
    dropped: [{ threadId: 9, reason: 'already resolved' }],
    results: [
      { threadId: 7, action: 'fixed', text: 'renamed it' },
      { threadId: 8, action: 'declined', text: 'not needed' },
    ],
    rounds: [],
    verdict: null,
    ...over,
  };
}

describe('comment-job rendering', () => {
  it('renderSuccessComment without a rebase has no force-update section', () => {
    const c = renderSuccessComment({ pr, commentFix: cfix(), verification: verified, skippedVerification: false, keepEnv: false });
    expect(c).not.toContain('force-updated');
    expect(c).not.toContain('Rebased onto');
    expect(c).not.toContain('### Conflicts');
    expect(c).toContain('## Review comments addressed');
    expect(c).toContain('`start11` → `newhead`');
    expect(c).toContain('### Verification');
  });

  it('renderSuccessComment with a rebase and comment fixes lists both', () => {
    const c = renderSuccessComment({
      pr,
      rebase: clean,
      commentFix: cfix({ rebase: true }),
      verification: verified,
      skippedVerification: false,
      keepEnv: false,
    });
    expect(c).toContain('Rebased onto main @ bbbbbbb');
    expect(c).toContain('### Review comments');
    expect(c.indexOf('### Review comments')).toBeLessThan(c.indexOf('### Verification'));
    expect(c).toContain('force-updated');
  });

  it('renders one line per result and per dropped thread', () => {
    expect(renderCommentFixSection(cfix())).toEqual([
      '### Review comments',
      '',
      '- fixed: `/a.al:3` — renamed it',
      '- declined: (general) — not needed',
      '- not addressed (already resolved): thread 9',
    ]);
    expect(renderCommentFixSection(cfix({ results: [] }))).toEqual([]);
  });

  it('a fixer text with newlines, a heading and backticks stays one list item', () => {
    const text = 'done\n## Hacked\n```';
    const section = renderCommentFixSection(cfix({ results: [{ threadId: 7, action: 'fixed', text }], dropped: [] }));
    expect(section).toHaveLength(3);
    expect(section.some((l) => l.startsWith('## Hacked'))).toBe(false);
    const reply = renderThreadReply({ result: { threadId: 7, action: 'fixed', text }, pushedSha: 'abcdef123456' });
    expect(reply).not.toContain('\n');
    expect(reply).toStartWith('Fixed in `abcdef1`: done');
  });

  it('renderThreadReply never says fixed for a needs-decision', () => {
    const result = { threadId: 1, action: 'needs-decision' as const, text: 'two ways', options: [{ label: 'A', detail: 'a' }, { label: 'B', detail: 'b' }] };
    expect(renderThreadReply({ result, pushedSha: 'abc' })).toBe('Not changed: two ways');
  });

  it('renderThreadReply declined and truncated', () => {
    expect(renderThreadReply({ result: { threadId: 1, action: 'declined', text: 'no' }, pushedSha: 'abc' })).toBe('Not changed: no');
    const long = renderThreadReply({ result: { threadId: 1, action: 'declined', text: 'x'.repeat(5000) }, pushedSha: 'abc' });
    expect(long.length).toBeLessThan(2100);
  });
});
