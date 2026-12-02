import { CostExceededError, VerificationFailedError, type PipelineState, type VerificationOutput } from '../types/index.ts';
import { redactPat } from '../utils/git-auth.ts';
import { AL_ERROR_LINE } from './comment.ts';
import type { GateSummary } from './types.ts';

/** The stages whose failure is the verification gate's verdict rather than a failed job. */
export const GATE_STAGES = ['env-provision', 'build-and-test'] as const;
/** Cap on a gate failure's text, as kept in a round and shown in the review. */
export const MAX_GATE_FAILURE_CHARS = 4000;
/** Failed tests named per failed codeunit; the rest are counted. */
const MAX_FAILED_TESTS_PER_CODEUNIT = 3;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The compiler's and analyzers' error lines from the failed deploy rows, for a reader who
 * has only the outcome or the PR comment. alc usually prints project-relative
 * paths (`Feature Management\PontoFeature.Codeunit.al(1,10): error AL0264: ...`),
 * which are kept as they are. An absolute path loses its leading worktree root
 * (`worktreePath`) and, when the row carries a `projectPath`, the app directory
 * after it. A row's `app` is the app's *name*, never a path, so it is not used.
 * De-duplicated (alc repeats a diagnostic per compile pass) and capped at `max`.
 */
export function alErrorLines(
  verification: VerificationOutput | undefined,
  max = 10,
  worktreePath?: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of verification?.deploy ?? []) {
    if (!(row.compiled === false || row.published === false) || !row.error) continue;
    // `projectPath` is a passthrough field of the CLI's deploy row, not typed.
    const projectPath = (row as unknown as Record<string, unknown>).projectPath;
    const prefixes = pathPrefixes(worktreePath, typeof projectPath === 'string' ? projectPath : undefined);
    for (const raw of row.error.split(/\r?\n/)) {
      if (!AL_ERROR_LINE.test(raw)) continue;
      const line = stripPrefix(raw.trim(), prefixes);
      if (seen.has(line)) continue;
      seen.add(line);
      out.push(line);
      if (out.length >= max) return out;
    }
  }
  return out;
}

const isAbsolutePath = (p: string): boolean => /^(?:[A-Za-z]:[\\/]|[\\/])/.test(p);
const trimSeparators = (p: string): string => p.replace(/[\\/]+$/, '');

/** Most specific first: the app's own directory, then the worktree root. */
function pathPrefixes(worktreePath: string | undefined, projectPath: string | undefined): string[] {
  const out: string[] = [];
  const root = worktreePath ? trimSeparators(worktreePath) : undefined;
  if (projectPath) {
    const project = trimSeparators(projectPath);
    if (isAbsolutePath(project)) out.push(project);
    else if (root && project !== '' && project !== '.') out.push(`${root}/${project.replace(/^\.[\\/]/, '')}`);
  }
  if (root) out.push(root);
  return out.filter((p) => p !== '');
}

/** Same path with `\` and `/` interchangeable and case ignored (length-preserving). */
const comparable = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

function stripPrefix(line: string, prefixes: string[]): string {
  if (!isAbsolutePath(line)) return line;
  const l = comparable(line);
  for (const p of prefixes) {
    const c = comparable(p);
    if (l.startsWith(`${c}/`)) return line.slice(p.length + 1);
  }
  return line;
}

/** One line per failed test codeunit: name, counts, and the first failed tests with their messages. */
function failedTestLines(verification: VerificationOutput | undefined): string[] {
  const out: string[] = [];
  for (const run of verification?.testRuns ?? []) {
    if (run.passed) continue;
    const name = run.codeunitName ? `${run.codeunitId} ${run.codeunitName}` : String(run.codeunitId);
    const failed = run.tests.filter((t) => !/^pass/i.test(t.result) && !/^skip/i.test(t.result));
    const named = failed
      .slice(0, MAX_FAILED_TESTS_PER_CODEUNIT)
      .map((t) => (t.errorMessage ? `${t.name}: ${t.errorMessage.replace(/\s+/g, ' ').trim()}` : t.name));
    const more = failed.length > named.length ? `; +${failed.length - named.length} more` : '';
    out.push(
      `test codeunit ${name}: ${run.summary.failed} of ${run.summary.total} failed` +
        (named.length > 0 ? ` — ${named.join('; ')}${more}` : ''),
    );
  }
  return out;
}

/**
 * null error = the gate passed. An error raised at a gate stage becomes a red
 * summary: VerificationFailedError is coder-fixable, anything else is not.
 * An error from any other stage returns null (not a gate result).
 *
 * "Raised at a gate stage" is read from `state.terminalError.stage`, which the
 * orchestrator records before rethrowing. A cost cap is never a gate verdict.
 * With `pat`, the PAT is redacted before the text is cut, so no prefix of it
 * can survive at the cut.
 */
export function gateSummary(
  state: PipelineState,
  err: unknown | null,
  worktreePath?: string,
  pat = '',
): GateSummary | null {
  if (err === null || err === undefined) return { verdict: 'green', coderFixable: false, failure: null };
  if (err instanceof CostExceededError) return null;
  const stage = state.terminalError?.stage;
  if (!stage || !(GATE_STAGES as readonly string[]).includes(stage)) return null;
  const coderFixable = err instanceof VerificationFailedError;
  const lines = [messageOf(err)];
  if (coderFixable) {
    const verification = state.outputs.verification as VerificationOutput | undefined;
    lines.push(...alErrorLines(verification, 10, worktreePath), ...failedTestLines(verification));
  }
  const text = redactPat(lines.join('\n'), pat);
  const failure = text.length <= MAX_GATE_FAILURE_CHARS ? text : `${text.slice(0, MAX_GATE_FAILURE_CHARS - 16)}\n[... cut]`;
  return { verdict: 'red', coderFixable, failure };
}
