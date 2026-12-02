import { describe, it, expect, beforeEach, afterEach, setDefaultTimeout, spyOn } from 'bun:test';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { devNull, tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createPrFixGit, gitHooksDisabledEnv } from '../../src/prfix/prfix-git.ts';
import { applyWorktreeOverlay } from '../../src/services/worktree-overlay.ts';
import { HeadMovedError } from '../../src/suggestions/suggestion-git.ts';
import { makeTestConfig } from '../helpers/app-config.ts';
import { spyGitLock } from '../helpers/spy-git-lock.ts';
import type { GitLock } from '../../src/utils/git-lock.ts';

const execFileAsync = promisify(execFile);

// Real git repos on Windows take seconds per test; Bun's default is 5s.
setDefaultTimeout(30000);

const BOT_NAME = 'PrFix Bot';

// Deliberately node:child_process, not Bun.spawn: Bun.spawn races on Windows
// in the full suite. See tests/services/worktree-manager.test.ts.
async function runGit(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf-8' });
    return stdout;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`git ${args.join(' ')} (in ${cwd}) failed: ${e.stderr || e.stdout || String(err)}`);
  }
}

async function clone(from: string, to: string, root: string, name: string, email: string): Promise<void> {
  await runGit(['clone', from, to], root);
  await runGit(['config', 'user.email', email], to);
  await runGit(['config', 'user.name', name], to);
}

async function commitFile(dir: string, file: string, content: string, message: string): Promise<string> {
  writeFileSync(join(dir, file), content, 'utf-8');
  await runGit(['add', file], dir);
  await runGit(['commit', '-m', message], dir);
  return (await runGit(['rev-parse', 'HEAD'], dir)).trim();
}

let root: string;
let originPath: string;
let targetRepoPath: string;
let worktreeBase: string;
let dev: string; // pushes feat/x
let other: string; // pushes main
let head: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'prfixgit-'));
  originPath = join(root, 'origin.git');
  targetRepoPath = join(root, 'target');
  worktreeBase = join(root, 'worktrees');
  mkdirSync(originPath, { recursive: true });
  await runGit(['init', '--bare', '--initial-branch=main'], originPath);

  const seed = join(root, 'seed');
  await clone(originPath, seed, root, 'Test', 'test@example.com');
  await commitFile(seed, 'README.md', '# seed\n', 'seed');
  await commitFile(seed, 'Shared.al', 'a\nb\nc\n', 'shared');
  await runGit(['branch', '-M', 'main'], seed);
  await runGit(['push', 'origin', 'main'], seed);

  await clone(originPath, targetRepoPath, root, 'Test', 'test@example.com');

  dev = join(root, 'dev');
  await clone(originPath, dev, root, 'Dev', 'dev@example.com');
  await runGit(['checkout', '-b', 'feat/x'], dev);
  head = await commitFile(dev, 'Feature.al', 'feature\n', 'dev work');
  await runGit(['push', 'origin', 'feat/x'], dev);

  other = join(root, 'other');
  await clone(originPath, other, root, 'Other', 'other@example.com');
}, 30000);

afterEach(() => rmSync(root, { recursive: true, force: true }));

function git(gitLock?: GitLock) {
  return createPrFixGit({
    config: makeTestConfig({
      TARGET_REPO_PATH: targetRepoPath,
      WORKTREE_BASE: worktreeBase,
      BOT_GIT_NAME: BOT_NAME,
      BOT_GIT_EMAIL: 'bot@example.com',
    }),
    ...(gitLock ? { gitLock } : {}),
  });
}

const args = () => ({
  pullRequestId: 9,
  sourceRefName: 'refs/heads/feat/x',
  targetRefName: 'refs/heads/main',
  headCommit: head,
});

async function advanceMain(file: string, content: string, message = 'main moves'): Promise<string> {
  const sha = await commitFile(other, file, content, message);
  await runGit(['push', 'origin', 'main'], other);
  return sha;
}

async function originSha(branch: string): Promise<string> {
  return (await runGit(['rev-parse', `refs/heads/${branch}`], originPath)).trim();
}

describe('createWorktree', () => {
  it('createWorktree checks out the PR head on prfix/pr-<id>', async () => {
    const wt = await git().createWorktree(args());
    expect(wt.branch).toBe('prfix/pr-9');
    expect(wt.path).toBe(join(worktreeBase, 'prfix-9'));
    expect(wt.baseSha).toBe(head);
    expect(wt.targetSha).toBe(await originSha('main'));
    expect((await runGit(['rev-parse', 'HEAD'], wt.path)).trim()).toBe(head);
    const list = await runGit(['worktree', 'list', '--porcelain'], targetRepoPath);
    expect(list).toContain('locked');
  });

  it('createWorktree throws HeadMovedError when origin/<source> moved', async () => {
    await commitFile(dev, 'More.al', 'more\n', 'more');
    await runGit(['push', 'origin', 'feat/x'], dev);
    await expect(git().createWorktree(args())).rejects.toBeInstanceOf(HeadMovedError);
  });

  it('createWorktree throws when the source branch is gone', async () => {
    await runGit(['push', 'origin', '--delete', 'feat/x'], dev);
    await expect(git().createWorktree(args())).rejects.toThrow(/feat\/x/);
  });

  it('replaces its own leftover worktree, even mid-rebase', async () => {
    const g = git();
    await advanceMain('Shared.al', 'a\nMAIN\nc\n');
    const first = await g.createWorktree(args());
    await commitFile(first.path, 'Shared.al', 'a\nPR\nc\n', 'pr edit');
    expect((await g.startRebase(first.path, first.targetSha)).kind).toBe('conflict');
    const second = await g.createWorktree(args());
    expect(second.path).toBe(first.path);
    expect((await runGit(['rev-parse', 'HEAD'], second.path)).trim()).toBe(head);
  });
});

describe('isUpToDate', () => {
  it('isUpToDate: true before main moves, false after main gains a commit', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    expect(await g.isUpToDate(wt.path, wt.targetSha)).toBe(true);
    await advanceMain('Main.al', 'm\n');
    await g.removeWorktree(wt);
    const wt2 = await g.createWorktree(args());
    expect(await g.isUpToDate(wt2.path, wt2.targetSha)).toBe(false);
  });
});

describe('rebase', () => {
  it('clean rebase returns done and keeps the author', async () => {
    const target = await advanceMain('Main.al', 'm\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const step = await g.startRebase(wt.path, wt.targetSha);
    expect(step.kind).toBe('done');
    const newHead = (await runGit(['rev-parse', 'HEAD'], wt.path)).trim();
    if (step.kind === 'done') expect(step.head).toBe(newHead);
    expect((await runGit(['rev-parse', 'HEAD~1'], wt.path)).trim()).toBe(target);
    expect((await runGit(['log', '-1', '--format=%an'], wt.path)).trim()).toBe('Dev');
    expect((await runGit(['log', '-1', '--format=%cn'], wt.path)).trim()).toBe(BOT_NAME);
  });

  it('conflicting rebase returns conflict with commit, subject and files', async () => {
    await commitFile(dev, 'Shared.al', 'a\nPR\nc\n', 'pr edits shared');
    const prCommit = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    head = prCommit;
    await advanceMain('Shared.al', 'a\nMAIN\nc\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const step = await g.startRebase(wt.path, wt.targetSha);
    expect(step).toEqual({ kind: 'conflict', commit: prCommit, subject: 'pr edits shared', files: ['Shared.al'] });
    expect(await g.filesWithMarkers(wt.path, ['Shared.al'])).toEqual(['Shared.al']);
  });

  it('continueRebase after a manual resolution returns done', async () => {
    await commitFile(dev, 'Shared.al', 'a\nPR\nc\n', 'pr edits shared');
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    await advanceMain('Shared.al', 'a\nMAIN\nc\n');
    const g = git();
    const wt = await g.createWorktree(args());
    expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('conflict');
    writeFileSync(join(wt.path, 'Shared.al'), 'a\nMAIN\nPR\nc\n', 'utf-8');
    const step = await g.continueRebase(wt.path, ['Shared.al']);
    expect(step.kind).toBe('done');
    expect(await g.countCommits(wt.path, wt.targetSha)).toBe(2);
    expect((await runGit(['log', '-1', '--format=%an|%cn'], wt.path)).trim()).toBe(`Dev|${BOT_NAME}`);
    expect((await runGit(['show', 'HEAD:Shared.al'], wt.path)).replace(/\r/g, '')).toBe('a\nMAIN\nPR\nc\n');
  });

  it('drops a commit that became empty', async () => {
    // The PR's second commit makes the same change main has since made.
    await commitFile(dev, 'Same.al', 'same\n', 'same change');
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    await advanceMain('Same.al', 'same\n', 'same change on main');
    const g = git();
    const wt = await g.createWorktree(args());
    const mergeBase = (await runGit(['merge-base', head, wt.targetSha], targetRepoPath)).trim();
    expect(await g.countCommits(wt.path, mergeBase)).toBe(2);
    const step = await g.startRebase(wt.path, wt.targetSha);
    expect(step.kind).toBe('done');
    expect(await g.countCommits(wt.path, wt.targetSha)).toBe(1);
  });

  it('abortRebase restores the pre-rebase head', async () => {
    await commitFile(dev, 'Shared.al', 'a\nPR\nc\n', 'pr edits shared');
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    await advanceMain('Shared.al', 'a\nMAIN\nc\n');
    const g = git();
    const wt = await g.createWorktree(args());
    expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('conflict');
    await g.abortRebase(wt.path);
    expect(await g.headSha(wt.path)).toBe(head);
    expect((await runGit(['status', '--porcelain'], wt.path)).trim()).toBe('');
  });
});

describe('filesWithMarkers', () => {
  it('filesWithMarkers finds a file with <<<<<<< and ignores a resolved one', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Bad.al'), 'x\r\n<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> abc\r\n', 'utf-8');
    writeFileSync(join(wt.path, 'Good.al'), 'x\n// <<<<<<< not at line start\n', 'utf-8');
    writeFileSync(join(wt.path, 'Eq.al'), 'x\r\n=======\r\ny\r\n', 'utf-8');
    expect(await g.filesWithMarkers(wt.path, ['Bad.al', 'Good.al', 'Eq.al', 'Missing.al'])).toEqual(['Bad.al', 'Eq.al']);
  });
});

describe('push', () => {
  it('push updates the remote when the lease holds', async () => {
    await advanceMain('Main.al', 'm\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const step = await g.startRebase(wt.path, wt.targetSha);
    if (step.kind !== 'done') throw new Error('expected done');
    await g.push({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head });
    expect(await originSha('feat/x')).toBe(step.head);
  });

  it('push rejects when the remote moved', async () => {
    await advanceMain('Main.al', 'm\n');
    const g = git();
    const wt = await g.createWorktree(args());
    expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('done');
    const moved = await commitFile(dev, 'Late.al', 'late\n', 'late push');
    await runGit(['push', 'origin', 'feat/x'], dev);
    const err = await g
      .push({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HeadMovedError);
    expect((err as HeadMovedError).actual).toBe(moved);
    expect((err as HeadMovedError).expected).toBe(head);
    expect(await originSha('feat/x')).toBe(moved);
  });

  it('push rethrows a rejection when the remote did not move', async () => {
    await advanceMain('Main.al', 'm\n');
    const g = git();
    const wt = await g.createWorktree(args());
    expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('done');
    const hook = join(originPath, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "TF402455: policy says no" >&2\nexit 1\n', 'utf-8');
    chmodSync(hook, 0o755);
    const err = await g
      .push({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(HeadMovedError);
    expect((err as Error).message).toContain('TF402455');
    expect(await originSha('feat/x')).toBe(head);
  });
});

async function commitBytes(dir: string, file: string, content: Uint8Array, message: string): Promise<string> {
  writeFileSync(join(dir, file), content);
  await runGit(['add', file], dir);
  await runGit(['commit', '-m', message], dir);
  return (await runGit(['rev-parse', 'HEAD'], dir)).trim();
}

describe('conflict listing', () => {
  it('lists a non-ASCII conflicted file name verbatim (NUL-separated, not quoted)', async () => {
    const name = 'Ünïcode file.al';
    // Both sides add the file with different content: an add/add conflict.
    head = await commitFile(dev, name, 'PR\n', 'pr adds unicode');
    await runGit(['push', 'origin', 'feat/x'], dev);
    await advanceMain(name, 'MAIN\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const step = await g.startRebase(wt.path, wt.targetSha);
    expect(step.kind).toBe('conflict');
    if (step.kind === 'conflict') expect(step.files).toEqual([name]);
  });
});

describe('unresolvableConflicts', () => {
  it('reports a binary conflict, and not the text conflict beside it', async () => {
    await commitBytes(dev, 'Bin.dat', new Uint8Array([97, 0, 80, 82]), 'pr adds binary');
    head = await commitFile(dev, 'Shared.al', 'a\nPR\nc\n', 'pr edits shared');
    await runGit(['push', 'origin', 'feat/x'], dev);
    await commitBytes(other, 'Bin.dat', new Uint8Array([97, 0, 77, 65, 73, 78]), 'main adds binary');
    await advanceMain('Shared.al', 'a\nMAIN\nc\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const step = await g.startRebase(wt.path, wt.targetSha);
    expect(step.kind).toBe('conflict');
    expect(await g.unresolvableConflicts(wt.path)).toEqual([{ path: 'Bin.dat', kind: 'binary' }]);
  });

  it('reports a modify/delete conflict as one-sided', async () => {
    await runGit(['rm', '-q', 'Shared.al'], dev);
    await runGit(['commit', '-m', 'pr deletes shared'], dev);
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    await advanceMain('Shared.al', 'a\nMAIN\nc\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const step = await g.startRebase(wt.path, wt.targetSha);
    expect(step.kind).toBe('conflict');
    expect(await g.unresolvableConflicts(wt.path)).toEqual([{ path: 'Shared.al', kind: 'one-sided' }]);
  });

  it('reports nothing for a plain text conflict', async () => {
    head = await commitFile(dev, 'Shared.al', 'a\nPR\nc\n', 'pr edits shared');
    await runGit(['push', 'origin', 'feat/x'], dev);
    await advanceMain('Shared.al', 'a\nMAIN\nc\n');
    const g = git();
    const wt = await g.createWorktree(args());
    expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('conflict');
    expect(await g.unresolvableConflicts(wt.path)).toEqual([]);
  });
});

describe('fingerprintFiles', () => {
  it('hashes content and reports a missing file as null', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    const before = await g.fingerprintFiles(wt.path, ['Shared.al', 'Missing.al']);
    expect(typeof before['Shared.al']).toBe('string');
    expect(before['Missing.al']).toBeNull();
    writeFileSync(join(wt.path, 'Shared.al'), 'changed\n', 'utf-8');
    const after = await g.fingerprintFiles(wt.path, ['Shared.al']);
    expect(after['Shared.al']).not.toBe(before['Shared.al']);
  });
});

describe('unstagedChanges', () => {
  it('lists tracked files edited but not staged', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    expect(await g.unstagedChanges(wt.path)).toEqual([]);
    writeFileSync(join(wt.path, 'README.md'), 'edited\n', 'utf-8');
    writeFileSync(join(wt.path, 'Untracked.al'), 'new\n', 'utf-8');
    expect(await g.unstagedChanges(wt.path)).toEqual(['README.md']);
  });
});

describe('dirtyPaths', () => {
  it('is empty after a clean rebase with the overlay applied, and names a stray untracked file', async () => {
    await advanceMain('Main.al', 'm\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const overlayDir = join(root, 'overlay');
    mkdirSync(join(overlayDir, 'Banking Rulesets'), { recursive: true });
    writeFileSync(join(overlayDir, 'Banking Rulesets', '.cli-ruleset.json'), '{}', 'utf-8');
    expect(applyWorktreeOverlay(overlayDir, wt.path)).toEqual(['Banking Rulesets/.cli-ruleset.json']);
    expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('done');
    expect(await g.dirtyPaths(wt.path)).toEqual([]);
    mkdirSync(join(wt.path, 'sub'), { recursive: true });
    writeFileSync(join(wt.path, 'sub', 'Stray.al'), 'stray\n', 'utf-8');
    expect(await g.dirtyPaths(wt.path)).toEqual(['?? sub/Stray.al']);
  });
});

describe('countMergeCommits', () => {
  it('counts a real merge commit on the PR branch, and zero without one', async () => {
    await advanceMain('Main.al', 'm\n');
    const g = git();
    let wt = await g.createWorktree(args());
    expect(await g.countMergeCommits(wt.path, wt.targetSha)).toBe(0);
    await g.removeWorktree(wt);

    await runGit(['checkout', '-q', '-b', 'side'], dev);
    await commitFile(dev, 'Side.al', 'side\n', 'side work');
    await runGit(['checkout', '-q', 'feat/x'], dev);
    await commitFile(dev, 'More.al', 'more\n', 'more work');
    await runGit(['merge', '--no-ff', '-q', '-m', 'merge side', 'side'], dev);
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    wt = await g.createWorktree(args());
    expect(await g.countMergeCommits(wt.path, wt.targetSha)).toBe(1);
  });
});

describe('filesWithMarkers (diff3)', () => {
  it('detects a diff3 base marker line', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Diff3.al'), 'x\r\n||||||| merged common ancestors\r\nbase\r\n', 'utf-8');
    writeFileSync(join(wt.path, 'Bare.al'), 'x\n|||||||\ny\n', 'utf-8');
    expect(await g.filesWithMarkers(wt.path, ['Diff3.al', 'Bare.al'])).toEqual(['Diff3.al', 'Bare.al']);
  });
});

describe('changedFiles', () => {
  it('changedFiles lists A and M against the target', async () => {
    await runGit(['checkout', '-q', 'feat/x'], dev);
    await commitFile(dev, 'Shared.al', 'a\nb\nc\nd\n', 'edit shared');
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    const g = git();
    const wt = await g.createWorktree(args());
    const changed = await g.changedFiles(wt.path, wt.targetSha);
    expect(changed).toEqual([
      { status: 'A', file: 'Feature.al' },
      { status: 'M', file: 'Shared.al' },
    ]);
  });

  it('changedFiles reports D for a file the PR deleted', async () => {
    await runGit(['checkout', '-q', 'feat/x'], dev);
    await runGit(['rm', '-q', 'Shared.al'], dev);
    await runGit(['commit', '-m', 'delete shared'], dev);
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    const g = git();
    const wt = await g.createWorktree(args());
    const changed = await g.changedFiles(wt.path, wt.targetSha);
    expect(changed).toEqual([
      { status: 'A', file: 'Feature.al' },
      { status: 'D', file: 'Shared.al' },
    ]);
  });
});

describe('listFiles', () => {
  it('listFiles returns tracked .al files only', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Untracked.al'), 'u\n', 'utf-8');
    expect((await g.listFiles(wt.path, '*.al')).sort()).toEqual(['Feature.al', 'Shared.al']);
  });
});

describe('showFileAtRef', () => {
  it('showFileAtRef returns the content at the ref and null for a path added after it', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    expect(await g.showFileAtRef(wt.path, wt.targetSha, 'Shared.al')).toBe('a\nb\nc\n');
    expect(await g.showFileAtRef(wt.path, wt.targetSha, 'Feature.al')).toBeNull();
  });

  it('showFileAtRef preserves CRLF', async () => {
    await runGit(['config', 'core.autocrlf', 'false'], dev);
    await runGit(['checkout', '-q', 'feat/x'], dev);
    head = await commitFile(dev, 'Crlf.al', 'one\r\ntwo\r\n', 'crlf');
    await runGit(['push', 'origin', 'feat/x'], dev);
    const g = git();
    const wt = await g.createWorktree(args());
    const text = await g.showFileAtRef(wt.path, 'HEAD', 'Crlf.al');
    expect(text).toBe('one\r\ntwo\r\n');
  });
});

describe('showFileAtRef BOM', () => {
  it('showFileAtRef keeps a leading BOM', async () => {
    await runGit(['checkout', '-q', 'feat/x'], dev);
    writeFileSync(join(dev, 'Bom.al'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('aæ\n', 'utf-8')]));
    await runGit(['add', 'Bom.al'], dev);
    await runGit(['commit', '-m', 'bom'], dev);
    head = (await runGit(['rev-parse', 'HEAD'], dev)).trim();
    await runGit(['push', 'origin', 'feat/x'], dev);
    const g = git();
    const wt = await g.createWorktree(args());
    const text = await g.showFileAtRef(wt.path, 'HEAD', 'Bom.al');
    expect(text).not.toBeNull();
    expect(text!.charCodeAt(0)).toBe(0xfeff);
    expect(text).toBe('﻿aæ\n');
  });
});

describe('commitFiles', () => {
  it('commitFiles commits only the listed files with the bot as author and committer', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Feature.al'), 'renumbered\n', 'utf-8');
    writeFileSync(join(wt.path, 'Shared.al'), 'dirty\n', 'utf-8');
    const sha = await g.commitFiles(wt.path, ['Feature.al'], 'renumber');
    expect(sha).toBe((await runGit(['rev-parse', 'HEAD'], wt.path)).trim());
    expect((await runGit(['log', '-1', '--format=%an|%cn', 'HEAD'], wt.path)).trim()).toBe(`${BOT_NAME}|${BOT_NAME}`);
    expect((await runGit(['show', '--name-only', '--format=', 'HEAD'], wt.path)).trim()).toBe('Feature.al');
    expect(await g.unstagedChanges(wt.path)).toEqual(['Shared.al']);
  });

  it('commitFiles throws when nothing changed', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    await expect(g.commitFiles(wt.path, ['Feature.al'], 'noop')).rejects.toThrow('commitFiles: nothing to commit');
  });
});

describe('mergeBase', () => {
  it('mergeBase returns the fork point of a branch that is behind its target', async () => {
    const mainTip = await advanceMain('Main.al', 'm\n');
    const g = git();
    const wt = await g.createWorktree(args());
    const forkPoint = (await runGit(['rev-parse', `${head}~1`], wt.path)).trim();
    expect(await g.mergeBase(wt.path, mainTip)).toBe(forkPoint);
  });
});

describe('commitAll', () => {
  it('commitAll commits edits, additions and deletions with the bot identity', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    writeFileSync(join(wt.path, 'Added.al'), 'added\n', 'utf-8');
    rmSync(join(wt.path, 'Shared.al'));
    const sha = await g.commitAll(wt.path, 'fix comments');
    expect(sha).toBe((await runGit(['rev-parse', 'HEAD'], wt.path)).trim());
    expect((await runGit(['log', '-1', '--format=%an|%ae|%cn|%ce', 'HEAD'], wt.path)).trim()).toBe(
      `${BOT_NAME}|bot@example.com|${BOT_NAME}|bot@example.com`,
    );
    expect((await runGit(['show', '--name-status', '--format=', 'HEAD'], wt.path)).trim().split(/\r?\n/).sort()).toEqual([
      'A\tAdded.al',
      'D\tShared.al',
      'M\tFeature.al',
    ]);
    expect(await g.dirtyPaths(wt.path)).toEqual([]);
  });

  it('commitAll returns null when the tree is clean', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    expect(await g.commitAll(wt.path, 'noop')).toBeNull();
    expect((await runGit(['rev-parse', 'HEAD'], wt.path)).trim()).toBe(head);
  });

  it('commitAll does not commit a file listed in info/exclude', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    mkdirSync(join(wt.path, 'Banking Rulesets'), { recursive: true });
    writeFileSync(join(wt.path, 'Banking Rulesets', '.cli-ruleset.json'), '{}', 'utf-8');
    const exclude = (await runGit(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], wt.path)).trim();
    mkdirSync(join(exclude, '..'), { recursive: true });
    appendFileSync(exclude, '\nBanking Rulesets/.cli-ruleset.json\n', 'utf-8');
    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    expect(await g.commitAll(wt.path, 'fix')).not.toBeNull();
    expect((await runGit(['show', '--name-only', '--format=', 'HEAD'], wt.path)).trim()).toBe('Feature.al');
    expect(existsSync(join(wt.path, 'Banking Rulesets', '.cli-ruleset.json'))).toBe(true);
  });

  it('commitAll commits with --no-verify and core.hooksPath pointed at the null device', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    const realSpawn = Bun.spawn;
    const argvs: string[][] = [];
    const spy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[], opts: unknown) => {
      argvs.push([...cmd]);
      return (realSpawn as (c: string[], o: unknown) => unknown)(cmd, opts);
    }) as unknown as typeof Bun.spawn);
    try {
      expect(await g.commitAll(wt.path, 'fix')).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
    const commit = argvs.find((a) => a.includes('commit'));
    expect(commit).toBeDefined();
    const at = commit!.indexOf('commit');
    expect(commit!.slice(at)).toContain('--no-verify');
    expect(commit!.slice(0, 3)).toEqual(['git', '-c', `core.hooksPath=${devNull}`]);
  });

  it('no PrFixGit git call runs a hook from a relative core.hooksPath the worktree can write', async () => {
    await advanceMain('Main.al', 'm\n');
    const g = git();
    const wt = await g.createWorktree(args());
    // The repo's own config names a relative hooks dir; the fixer writes hooks into it.
    await runGit(['config', 'core.hooksPath', '.githooks'], targetRepoPath);
    mkdirSync(join(wt.path, '.githooks'), { recursive: true });
    // Markers go outside the worktree, so `clean -fd` cannot erase the evidence.
    const markers = join(root, 'hook-markers');
    mkdirSync(markers, { recursive: true });
    const markerDir = markers.replace(/\\/g, '/');
    const hooks = [
      'pre-commit',
      'prepare-commit-msg',
      'commit-msg',
      'post-commit',
      'post-index-change',
      'reference-transaction',
      'pre-push',
      'pre-rebase',
      'post-rewrite',
      'post-checkout',
    ];
    for (const h of hooks) {
      writeFileSync(join(wt.path, '.githooks', h), `#!/bin/sh\necho ran > "${markerDir}/${h}"\nexit 0\n`, 'utf-8');
      chmodSync(join(wt.path, '.githooks', h), 0o755);
    }
    const ran = () => hooks.filter((h) => existsSync(join(markers, h)));

    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    expect((await g.dirtyPaths(wt.path)).length).toBeGreaterThan(0);
    // The commit carries .githooks, so the hooks survive the rebase and the reset below.
    expect(await g.commitAll(wt.path, 'fix')).not.toBeNull();
    await g.pushPlain({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head });
    expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('done');
    writeFileSync(join(wt.path, 'Stray.al'), 'stray\n', 'utf-8');
    await g.resetHard(wt.path, (await runGit(['rev-parse', 'HEAD'], wt.path)).trim());
    expect(await g.dirtyPaths(wt.path)).toEqual([]);
    expect(existsSync(join(wt.path, '.githooks', 'post-index-change'))).toBe(true);
    expect(ran()).toEqual([]);

    // Control: a plain commit in the same worktree does run them.
    writeFileSync(join(wt.path, 'Feature.al'), 'edited again\n', 'utf-8');
    await runGit(['add', 'Feature.al'], wt.path);
    await runGit(['commit', '-m', 'control'], wt.path);
    expect(ran()).toContain('post-commit');
    expect(ran()).toContain('reference-transaction');
  }, 120000);
});

describe('hooks disabled on every git call', () => {
  it('every git process PrFixGit spawns starts with -c core.hooksPath=<null device>', async () => {
    await advanceMain('Main.al', 'm\n');
    const g = git();
    const realSpawn = Bun.spawn;
    const argvs: string[][] = [];
    const spy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[], opts: unknown) => {
      argvs.push([...cmd]);
      return (realSpawn as (c: string[], o: unknown) => unknown)(cmd, opts);
    }) as unknown as typeof Bun.spawn);
    try {
      const wt = await g.createWorktree(args());
      writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
      await g.dirtyPaths(wt.path);
      expect(await g.commitAll(wt.path, 'fix')).not.toBeNull();
      await g.pushPlain({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head });
      expect((await g.startRebase(wt.path, wt.targetSha)).kind).toBe('done');
      await g.resetHard(wt.path, head);
    } finally {
      spy.mockRestore();
    }
    const gitCalls = argvs.filter((a) => a[0] === 'git');
    expect(gitCalls.length).toBe(argvs.length);
    for (const a of gitCalls) expect(a.slice(0, 3)).toEqual(['git', '-c', `core.hooksPath=${devNull}`]);
    // The call kinds that can run a hook are all among them.
    const has = (sub: string) => gitCalls.some((a) => a.includes(sub));
    for (const sub of ['status', 'add', 'commit', 'push', 'rebase', 'reset', 'clean', 'worktree', 'fetch']) {
      expect(has(sub)).toBe(true);
    }
    // The commit still also says --no-verify, after the subcommand.
    const commit = gitCalls.find((a) => a.includes('commit'))!;
    expect(commit.slice(commit.indexOf('commit'))).toContain('--no-verify');
    expect(commit.filter((a) => a.startsWith('core.hooksPath='))).toHaveLength(1);
  }, 120000);
});

describe('gitHooksDisabledEnv', () => {
  it('a git process spawned with it runs no hook from a relative core.hooksPath', async () => {
    // What an agent session in a PR worktree runs: plain git, with the env only.
    await runGit(['config', 'core.hooksPath', '.githooks'], targetRepoPath);
    mkdirSync(join(targetRepoPath, '.githooks'), { recursive: true });
    const markers = join(root, 'env-hook-markers');
    mkdirSync(markers, { recursive: true });
    const markerDir = markers.replace(/\\/g, '/');
    const hooks = ['pre-commit', 'post-commit', 'post-index-change', 'reference-transaction'];
    for (const h of hooks) {
      writeFileSync(join(targetRepoPath, '.githooks', h), `#!/bin/sh\necho ran > "${markerDir}/${h}"\nexit 0\n`, 'utf-8');
      chmodSync(join(targetRepoPath, '.githooks', h), 0o755);
    }
    const ran = () => hooks.filter((h) => existsSync(join(markers, h)));
    const withEnv = (a: string[], env?: Record<string, string>) =>
      execFileAsync('git', a, { cwd: targetRepoPath, encoding: 'utf-8', env: { ...process.env, ...env } });

    const off = gitHooksDisabledEnv();
    writeFileSync(join(targetRepoPath, 'Feature.al'), 'edited\n', 'utf-8');
    await withEnv(['status'], off);
    await withEnv(['add', '-A'], off);
    await withEnv(['commit', '-m', 'fix'], off);
    expect(ran()).toEqual([]);

    // Control: the same calls without the env do run them.
    writeFileSync(join(targetRepoPath, 'Feature.al'), 'edited again\n', 'utf-8');
    await withEnv(['add', '-A']);
    await withEnv(['commit', '-m', 'control']);
    expect(ran()).toContain('pre-commit');
    expect(ran()).toContain('post-commit');
  }, 120000);
});

describe('resetHard', () => {
  it('resetHard drops a commit and untracked files but keeps an excluded file', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    const exclude = (await runGit(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], wt.path)).trim();
    mkdirSync(join(exclude, '..'), { recursive: true });
    appendFileSync(exclude, '\nKept.json\n', 'utf-8');
    writeFileSync(join(wt.path, 'Kept.json'), '{}', 'utf-8');
    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    expect(await g.commitAll(wt.path, 'fix')).not.toBeNull();
    writeFileSync(join(wt.path, 'Stray.al'), 'stray\n', 'utf-8');
    await g.resetHard(wt.path, head);
    expect((await runGit(['rev-parse', 'HEAD'], wt.path)).trim()).toBe(head);
    expect(existsSync(join(wt.path, 'Stray.al'))).toBe(false);
    expect(existsSync(join(wt.path, 'Kept.json'))).toBe(true);
    expect(await g.dirtyPaths(wt.path)).toEqual([]);
  });
});

describe('diff', () => {
  it('diff is capped', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Big.al'), `${'x'.repeat(99)}\n`.repeat(300), 'utf-8');
    const sha = await g.commitAll(wt.path, 'big');
    expect(sha).not.toBeNull();
    const text = await g.diff(wt.path, head, sha!);
    expect(text).toStartWith('diff --git a/Big.al b/Big.al');
    expect(text.length).toBe(20_000 + '\n… (truncated)'.length);
    expect(text).toEndWith('\n… (truncated)');
  });
});

describe('pushPlain', () => {
  it('pushPlain fast-forwards the remote branch', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    const sha = await g.commitAll(wt.path, 'fix');
    await g.pushPlain({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head });
    expect(await originSha('feat/x')).toBe(sha!);
  });

  it('pushPlain throws HeadMovedError when the remote moved, and never forces', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    await g.commitAll(wt.path, 'fix');
    const moved = await commitFile(dev, 'Late.al', 'late\n', 'late push');
    await runGit(['push', 'origin', 'feat/x'], dev);
    const err = await g
      .pushPlain({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HeadMovedError);
    expect((err as HeadMovedError).actual).toBe(moved);
    // A forcing push would have overwritten the remote.
    expect(await originSha('feat/x')).toBe(moved);
  });

  it('pushPlain hands git no force flag and no + refspec', async () => {
    const g = git();
    const wt = await g.createWorktree(args());
    writeFileSync(join(wt.path, 'Feature.al'), 'edited\n', 'utf-8');
    await g.commitAll(wt.path, 'fix');
    const realSpawn = Bun.spawn;
    const argvs: string[][] = [];
    const spy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[], opts: unknown) => {
      argvs.push([...cmd]);
      return (realSpawn as (c: string[], o: unknown) => unknown)(cmd, opts);
    }) as unknown as typeof Bun.spawn);
    try {
      await g.pushPlain({ path: wt.path, sourceRefName: 'refs/heads/feat/x', expectedRemoteSha: head });
    } finally {
      spy.mockRestore();
    }
    const push = argvs.find((a) => a.includes('push'));
    expect(push).toBeDefined();
    expect(push!.some((a) => /^--force/.test(a))).toBe(false);
    expect(push!.some((a) => a.startsWith('+'))).toBe(false);
    expect(push!.some((a) => a === '-f')).toBe(false);
  });
});

describe('rangeDiff and fileDiff', () => {
  it('rangeDiff and fileDiff return git\'s text and cap at 20 000 chars', async () => {
    const big = `${'x'.repeat(99)}\n`.repeat(300); // 30 000 chars
    await advanceMain('Big.al', big, 'big on main');
    const g = git();
    const wt = await g.createWorktree(args());
    const step = await g.startRebase(wt.path, wt.targetSha);
    if (step.kind !== 'done') throw new Error('expected done');

    const range = await g.rangeDiff(wt.path, wt.targetSha, head, step.head);
    expect(range).toContain('dev work');
    expect(range).toContain(head.slice(0, 7));

    const small = await g.fileDiff(wt.path, head, step.head, 'Shared.al');
    expect(small).toBe('');
    const capped = await g.fileDiff(wt.path, head, step.head, 'Big.al');
    expect(capped).toStartWith('diff --git a/Big.al b/Big.al');
    expect(capped.length).toBe(20_000 + '\n… (truncated)'.length);
    expect(capped).toEndWith('\n… (truncated)');
  });
});

describe('gitLock', () => {
  it('base-clone commands go through the lock; worktree commands do not', async () => {
    const spy = spyGitLock();
    const g = git(spy.lock);

    const wt = await g.createWorktree(args());
    const afterCreate = spy.calls();
    expect(afterCreate).toBeGreaterThan(0);

    await g.headSha(wt.path);
    writeFileSync(join(wt.path, 'Feature.al'), 'changed\n', 'utf-8');
    await g.commitFiles(wt.path, ['Feature.al'], 'renumber');
    await g.isUpToDate(wt.path, wt.targetSha);
    expect(spy.calls()).toBe(afterCreate);

    await g.removeWorktree(wt);
    expect(spy.calls()).toBeGreaterThan(afterCreate);
    expect(spy.maxActive()).toBe(1);
  });

  it('two concurrent createWorktree calls serialize on the lock', async () => {
    const spy = spyGitLock();
    const g = git(spy.lock);
    const [a, b] = await Promise.all([
      g.createWorktree(args()),
      g.createWorktree({ ...args(), pullRequestId: 10 }),
    ]);
    expect(spy.maxActive()).toBe(1);
    expect(spy.calls()).toBeGreaterThan(1);
    expect((await runGit(['rev-parse', 'HEAD'], a.path)).trim()).toBe(head);
    expect((await runGit(['rev-parse', 'HEAD'], b.path)).trim()).toBe(head);
  });
});
