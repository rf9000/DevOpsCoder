import { describe, it, expect } from 'bun:test';
import { loadPrFixConfig, splitNinjaCommand } from '../../src/prfix/config.ts';

const env: Record<string, string> = {
  AZURE_DEVOPS_PAT: 'test-pat',
  AZURE_DEVOPS_ORG: 'my-org',
  AZURE_DEVOPS_PROJECT: 'my-project',
  ADO_REPOSITORY_NAME: 'test-repo',
  TARGET_REPO_PATH: '/repos/continia-banking',
  WORKTREE_BASE: '/repos/.worktrees',
  MAX_COST_USD_PER_WI: '5.00',
  CONTINIA_ENV_PROFILE_ID: 'profile-123',
  CONTINIA_API_TOKEN: 'tok-abc',
  BOT_GIT_NAME: 'Bot',
  BOT_GIT_EMAIL: 'bot@example.com',
};

describe('loadPrFixConfig', () => {
  it('defaults', () => {
    const c = loadPrFixConfig(env);
    expect(c.maxConflictCommits).toBe(3);
    expect(c.maxConflictFiles).toBe(10);
    expect(c.resolverMaxTurns).toBe(40);
    expect(c.app.maxTestFixAttempts).toBe(0);
  });

  it('reads PRFIX_MAX_CONFLICT_COMMITS / PRFIX_MAX_CONFLICT_FILES / REBASE_RESOLVER_MAX_TURNS', () => {
    const c = loadPrFixConfig({
      ...env,
      PRFIX_MAX_CONFLICT_COMMITS: '5',
      PRFIX_MAX_CONFLICT_FILES: '7',
      REBASE_RESOLVER_MAX_TURNS: '12',
    });
    expect(c.maxConflictCommits).toBe(5);
    expect(c.maxConflictFiles).toBe(7);
    expect(c.resolverMaxTurns).toBe(12);
  });

  it('rejects 0 and non-integers', () => {
    for (const key of ['PRFIX_MAX_CONFLICT_COMMITS', 'PRFIX_MAX_CONFLICT_FILES', 'REBASE_RESOLVER_MAX_TURNS']) {
      expect(() => loadPrFixConfig({ ...env, [key]: '0' })).toThrow(key);
      expect(() => loadPrFixConfig({ ...env, [key]: '1.5' })).toThrow(key);
    }
  });

  it('requires BOT_GIT_NAME and BOT_GIT_EMAIL', () => {
    expect(() => loadPrFixConfig({ ...env, BOT_GIT_NAME: '', BOT_GIT_EMAIL: '' })).toThrow(
      /BOT_GIT_NAME[\s\S]*BOT_GIT_EMAIL/,
    );
  });

  it('sets stage timeouts', () => {
    const t = loadPrFixConfig(env).app.stageTimeoutMs;
    expect(t['pr-intake']).toBe(120_000);
    expect(t['pr-worktree']).toBe(300_000);
    expect(t['rebase-onto-target']).toBe(4 * 1_800_000);
    expect(t['push-rebased']).toBe(300_000);
    expect(t['pr-comment']).toBe(120_000);
  });

  it('lets explicit STAGE_TIMEOUT_MS_* values win', () => {
    const t = loadPrFixConfig({
      ...env,
      STAGE_TIMEOUT_MS_PR_INTAKE: '1000',
      STAGE_TIMEOUT_MS_PR_WORKTREE: '2000',
      STAGE_TIMEOUT_MS_REBASE_ONTO_TARGET: '3000',
      STAGE_TIMEOUT_MS_PUSH_REBASED: '4000',
      STAGE_TIMEOUT_MS_PR_COMMENT: '5000',
    }).app.stageTimeoutMs;
    expect([t['pr-intake'], t['pr-worktree'], t['rebase-onto-target'], t['push-rebased'], t['pr-comment']]).toEqual([
      1000, 2000, 3000, 4000, 5000,
    ]);
  });

  it('renumber-collisions timeout: max(300000, 2 * NINJA_CALL_TIMEOUT_MS * 5), explicit value wins', () => {
    expect(loadPrFixConfig(env).app.stageTimeoutMs['renumber-collisions']).toBe(600_000);
    expect(loadPrFixConfig({ ...env, NINJA_CALL_TIMEOUT_MS: '10000' }).app.stageTimeoutMs['renumber-collisions']).toBe(300_000);
    expect(loadPrFixConfig({ ...env, NINJA_CALL_TIMEOUT_MS: '90000' }).app.stageTimeoutMs['renumber-collisions']).toBe(900_000);
    expect(
      loadPrFixConfig({ ...env, STAGE_TIMEOUT_MS_RENUMBER_COLLISIONS: '7000' }).app.stageTimeoutMs['renumber-collisions'],
    ).toBe(7000);
  });

  it('defaults the Ninja knobs', () => {
    const c = loadPrFixConfig(env);
    expect(c.renumberCollisions).toBe(true);
    expect(c.ninjaCallTimeoutMs).toBe(60_000);
    expect(c.ninjaCommand).toEqual(splitNinjaCommand('npx -y @vjeko.com/al-object-id-ninja-mcp@1.0.2', process.platform));
  });

  it('reads PRFIX_RENUMBER_COLLISIONS=false, NINJA_MCP_COMMAND and NINJA_CALL_TIMEOUT_MS', () => {
    const c = loadPrFixConfig({
      ...env,
      PRFIX_RENUMBER_COLLISIONS: 'false',
      NINJA_MCP_COMMAND: 'node  ninja.js',
      NINJA_CALL_TIMEOUT_MS: '1500',
    });
    expect(c.renumberCollisions).toBe(false);
    expect(c.ninjaCallTimeoutMs).toBe(1500);
    expect(c.ninjaCommand).toEqual(splitNinjaCommand('node ninja.js', process.platform));
  });

  it('rejects an invalid NINJA_CALL_TIMEOUT_MS', () => {
    expect(() => loadPrFixConfig({ ...env, NINJA_CALL_TIMEOUT_MS: '0' })).toThrow('NINJA_CALL_TIMEOUT_MS');
    expect(() => loadPrFixConfig({ ...env, NINJA_CALL_TIMEOUT_MS: '1.5' })).toThrow('NINJA_CALL_TIMEOUT_MS');
  });

  it('falls back to the default for a blank NINJA_MCP_COMMAND', () => {
    expect(loadPrFixConfig({ ...env, NINJA_MCP_COMMAND: '  ' }).ninjaCommand).toEqual(
      splitNinjaCommand('npx -y @vjeko.com/al-object-id-ninja-mcp@1.0.2', process.platform),
    );
  });
});

describe('PRFIX_APPROVAL_TTL_HOURS', () => {
  it('PRFIX_APPROVAL_TTL_HOURS defaults to 24 and rejects 0', () => {
    expect(loadPrFixConfig(env).approvalTtlHours).toBe(24);
    expect(loadPrFixConfig({ ...env, PRFIX_APPROVAL_TTL_HOURS: '' }).approvalTtlHours).toBe(24);
    expect(loadPrFixConfig({ ...env, PRFIX_APPROVAL_TTL_HOURS: '0.5' }).approvalTtlHours).toBe(0.5);
    expect(() => loadPrFixConfig({ ...env, PRFIX_APPROVAL_TTL_HOURS: '0' })).toThrow(/PRFIX_APPROVAL_TTL_HOURS/);
    expect(() => loadPrFixConfig({ ...env, PRFIX_APPROVAL_TTL_HOURS: 'abc' })).toThrow(/PRFIX_APPROVAL_TTL_HOURS/);
  });
});

describe('splitNinjaCommand', () => {
  it('splits on whitespace off win32', () => {
    expect(splitNinjaCommand('  npx -y	@vjeko.com/al-object-id-ninja-mcp ', 'linux')).toEqual({
      command: 'npx',
      args: ['-y', '@vjeko.com/al-object-id-ninja-mcp'],
    });
  });

  it('prefixes cmd /c on win32', () => {
    expect(splitNinjaCommand('npx -y @vjeko.com/al-object-id-ninja-mcp', 'win32')).toEqual({
      command: 'cmd',
      args: ['/c', 'npx', '-y', '@vjeko.com/al-object-id-ninja-mcp'],
    });
  });
});

describe('NINJA_GIT_EMAIL / NINJA_GIT_NAME', () => {
  const base = env;
  it('absent: no identity', () => {
    expect(loadPrFixConfig(base).ninjaGitIdentity).toBeUndefined();
  });
  it('email and name are read; blank name is dropped', () => {
    expect(loadPrFixConfig({ ...base, NINJA_GIT_EMAIL: ' ninja@x ', NINJA_GIT_NAME: 'Ninja' }).ninjaGitIdentity).toEqual({ email: 'ninja@x', name: 'Ninja' });
    expect(loadPrFixConfig({ ...base, NINJA_GIT_EMAIL: 'ninja@x', NINJA_GIT_NAME: ' ' }).ninjaGitIdentity).toEqual({ email: 'ninja@x' });
  });
  it('a name without an email is rejected', () => {
    expect(() => loadPrFixConfig({ ...base, NINJA_GIT_NAME: 'Ninja' })).toThrow(/NINJA_GIT_EMAIL/);
  });
});

describe('Plan 18 fix-pr comment knobs', () => {
  it('PRFIX_COMMENT_FIX_ATTEMPTS defaults to 1, accepts 0, blank means default', () => {
    expect(loadPrFixConfig(env).commentFixAttempts).toBe(1);
    expect(loadPrFixConfig({ ...env, PRFIX_COMMENT_FIX_ATTEMPTS: '0' }).commentFixAttempts).toBe(0);
    expect(loadPrFixConfig({ ...env, PRFIX_COMMENT_FIX_ATTEMPTS: '' }).commentFixAttempts).toBe(1);
    expect(() => loadPrFixConfig({ ...env, PRFIX_COMMENT_FIX_ATTEMPTS: '-1' })).toThrow(/Invalid configuration/);
  });

  it('stage timeouts for fix-comments and reply-threads, env wins', () => {
    const c = loadPrFixConfig(env);
    expect(c.app.stageTimeoutMs['fix-comments']).toBe(1_800_000);
    expect(c.app.stageTimeoutMs['reply-threads']).toBe(120_000);
    const o = loadPrFixConfig({ ...env, STAGE_TIMEOUT_MS_FIX_COMMENTS: '5000', STAGE_TIMEOUT_MS_REPLY_THREADS: '7000' });
    expect(o.app.stageTimeoutMs['fix-comments']).toBe(5000);
    expect(o.app.stageTimeoutMs['reply-threads']).toBe(7000);
    expect(o.app.maxTestFixAttempts).toBe(0);
  });
});
