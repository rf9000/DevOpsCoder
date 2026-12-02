import { describe, it, expect } from 'bun:test';
import { GATE_STAGES, MAX_GATE_FAILURE_CHARS, gateSummary } from '../../src/prfix/gate.ts';
import { createInitialState } from '../../src/pipeline/orchestrator.ts';
import { CostExceededError, VerificationFailedError, type PipelineState, type VerificationOutput } from '../../src/types/index.ts';

function failedAt(stage: string, outputs: Record<string, unknown> = {}): PipelineState {
  const state = createInitialState(42, 'pr-42', new Date('2026-12-01T00:00:00.000Z'));
  state.terminalError = { stage, message: 'x', at: '2026-12-01T00:00:00.000Z' };
  Object.assign(state.outputs, outputs);
  return state;
}

const RED: VerificationOutput = {
  attempts: 0,
  compiled: false,
  deploy: [
    {
      app: 'Continia Banking',
      compiled: false,
      published: false,
      code: 'compile-failed',
      error: 'Microsoft (R) AL Compiler\n/wt/prfix-42/App\\A.al(1,10): error AL0118: The name X does not exist\nCompilation ended',
    },
  ],
  testRuns: [
    { attempt: 0, codeunitId: 7, codeunitName: 'Green Tests', passed: true, summary: { total: 1, passed: 1, failed: 0, skipped: 0 }, tests: [] },
    {
      attempt: 0,
      codeunitId: 8,
      codeunitName: 'Red Tests',
      passed: false,
      summary: { total: 3, passed: 1, failed: 2, skipped: 0 },
      tests: [
        { name: 'TestA', result: 'Fail', errorMessage: 'Assert failed: expected 1' },
        { name: 'TestB', result: 'Pass' },
      ],
    },
  ],
  passed: false,
};

describe('gateSummary', () => {
  it('names the gate stages', () => {
    expect([...GATE_STAGES]).toEqual(['env-provision', 'build-and-test']);
  });

  it('no error is green', () => {
    expect(gateSummary(failedAt('build-and-test'), null)).toEqual({ verdict: 'green', coderFixable: false, failure: null });
  });

  it('VerificationFailedError at build-and-test is red and coder-fixable, with AL error lines', () => {
    const state = failedAt('build-and-test', { verification: RED });
    const g = gateSummary(state, new VerificationFailedError(0, false, 'compile failed'), '/wt/prfix-42');
    expect(g?.verdict).toBe('red');
    expect(g?.coderFixable).toBe(true);
    expect(g?.failure).toContain('verification failed after 0 fix attempt(s): compile failed');
    expect(g?.failure).toContain('App\\A.al(1,10): error AL0118: The name X does not exist');
    expect(g?.failure).not.toContain('/wt/prfix-42');
    expect(g?.failure).toContain('Red Tests');
    expect(g?.failure).toContain('TestA');
    expect(g?.failure).toContain('Assert failed: expected 1');
    expect(g?.failure).not.toContain('Green Tests');
  });

  it('a plain error at build-and-test is red and not coder-fixable', () => {
    const g = gateSummary(failedAt('build-and-test', { verification: RED }), new Error('could not deploy App: symbol-fetch-failed'));
    expect(g).toEqual({ verdict: 'red', coderFixable: false, failure: 'could not deploy App: symbol-fetch-failed' });
  });

  it('an error at env-provision is red and not coder-fixable', () => {
    const g = gateSummary(failedAt('env-provision'), new Error('env create failed'));
    expect(g).toEqual({ verdict: 'red', coderFixable: false, failure: 'env create failed' });
  });

  it('an error at rebase-onto-target is not a gate result', () => {
    expect(gateSummary(failedAt('rebase-onto-target'), new Error('boom'))).toBeNull();
    expect(gateSummary(failedAt('fix-comments'), new Error('boom'))).toBeNull();
  });

  it('a cost cap is never a gate result', () => {
    expect(gateSummary(failedAt('build-and-test'), new CostExceededError(6, 5, 'build-and-test'))).toBeNull();
  });

  it('redacts the PAT before the cut, so no prefix of it survives', () => {
    const pat = 'secret-pat-0123456789';
    const lead = 'x'.repeat(MAX_GATE_FAILURE_CHARS - 26);
    const g = gateSummary(failedAt('build-and-test'), new Error(`${lead}${pat} and more ${'y'.repeat(100)}`), undefined, pat);
    expect(g?.failure).not.toContain('secret-pat');
    expect(g?.failure).toContain('<redacted>');
    expect(g?.failure?.length).toBeLessThanOrEqual(MAX_GATE_FAILURE_CHARS);
  });

  it('the failure text is capped at MAX_GATE_FAILURE_CHARS', () => {
    const g = gateSummary(failedAt('build-and-test'), new Error('x'.repeat(MAX_GATE_FAILURE_CHARS * 2)));
    expect(g?.failure?.length).toBeLessThanOrEqual(MAX_GATE_FAILURE_CHARS);
  });
});
