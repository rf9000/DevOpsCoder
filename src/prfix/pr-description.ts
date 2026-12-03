import { z } from 'zod';
import type { AgentRunner } from '../pipeline/agent-stage.ts';
import type { Stage } from '../pipeline/stage.ts';
import { STRUCTURED_OUTPUT_DENIED_TOOLS } from '../pipeline/stages/_stage-helpers.ts';
import type { AdoClient, PullRequestUpdater } from '../sdk/azure-devops-client.ts';
import { AgentOutputParseError } from '../services/claude-agent-runner.ts';
import type { PipelineCostInfo, PipelineState, WorktreeContext } from '../types/index.ts';
import { createCostTracker } from '../utils/cost-tracker.ts';
import { redactPat } from '../utils/git-auth.ts';
import type { Logger } from '../utils/logger.ts';
import { effortFor, modelFor } from '../utils/model-selection.ts';
import { createToolUsageTracker } from '../utils/tool-usage-tracker.ts';
import type { PrFixConfig } from './config.ts';
import { FIX_COMMENTS_DENIED_TOOLS } from './fix-comments.ts';
import type { PrFixGit } from './prfix-git.ts';
import type { CommentFixOutput, DescriptionProposal, PrFixInput } from './types.ts';

/**
 * After a comment fix passed the gate: is the PR's own title and description
 * still true? One call without tools (both diffs are in the prompt), in a
 * fresh session for the reason `pr-message` has one: a session that saw the
 * fix round would narrate it. The answer is a proposal only. The admin sees it
 * next to the current text in the review, and `update-description` writes it
 * after the push when they asked for that.
 */

/** Azure DevOps refuses a longer title or description. */
export const MAX_PR_TITLE_CHARS = 400;
export const MAX_PR_DESCRIPTION_CHARS = 4000;
/** Cost key and log label. The model and effort are the `pr-message` step's. */
export const PR_DESCRIPTION_STEP = 'pr-description';
/** The call reads two diffs and edits a few lines; it must never hold a green job hostage. */
export const PR_DESCRIPTION_TIMEOUT_MS = 3 * 60_000;
const MAX_REASON_CHARS = 600;

export const descriptionOutputSchema = z.object({
  change: z.boolean(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  reason: z.string().nullish(),
});

export type DescriptionOutput = z.infer<typeof descriptionOutputSchema>;

/** A fence longer than any backtick run in `text`, so the text cannot close it. */
function fenced(text: string, lang = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

export function buildDescriptionPrompt(a: {
  prId: number;
  title: string;
  description: string;
  diff: string;
  fixDiff: string;
}): string {
  return [
    `# Check the title and description of PR ${a.prId}`,
    '',
    'A fix was added to this pull request. Decide whether its title and description are still true.',
    '',
    '## Current title',
    '',
    fenced(a.title),
    '',
    '## Current description',
    '',
    a.description.trim() === '' ? '_(empty)_' : fenced(a.description),
    '',
    '## The fix that was just added',
    '',
    fenced(a.fixDiff, 'diff'),
    '',
    "## The pull request's whole diff, fix included",
    '',
    fenced(a.diff, 'diff'),
  ].join('\n');
}

/**
 * The stored proposal for the model's answer, or null when the text stays as
 * it is: the model said so, or what it returned equals the current text.
 * Throws when the answer cannot be used (a text ADO would refuse), so the
 * caller records nothing rather than something it cannot apply.
 */
export function proposalFrom(
  value: DescriptionOutput,
  current: { title: string; description: string },
  redact: (s: string) => string,
): DescriptionProposal | null {
  if (!value.change) return null;
  const title = redact((value.title ?? '').trim()) || current.title;
  const description = value.description == null ? current.description : redact(value.description);
  if (title === current.title && description === current.description) return null;
  if (title.length > MAX_PR_TITLE_CHARS) throw new Error(`proposed title is ${title.length} characters (limit ${MAX_PR_TITLE_CHARS})`);
  if (description.length > MAX_PR_DESCRIPTION_CHARS) {
    throw new Error(`proposed description is ${description.length} characters (limit ${MAX_PR_DESCRIPTION_CHARS})`);
  }
  return {
    basedOn: current,
    title,
    description,
    reason: redact((value.reason ?? '').trim()).slice(0, MAX_REASON_CHARS),
  };
}

export interface ProposeDescriptionDeps {
  prfix: PrFixConfig;
  runner: AgentRunner;
  ado: Pick<AdoClient, 'getPullRequest'>;
  git: Pick<PrFixGit, 'diff'>;
  logger: Logger;
  /** Contents of `src/prompts/pr-description.md`. */
  promptTemplate: string;
  timeoutMs?: number;
}

/**
 * Fills `commentFix.description` for a green head: a proposal, or null when
 * the text still holds. Best-effort by contract: it never throws, and on any
 * failure (the PR cannot be read, the call fails or times out, the cost cap is
 * reached) it leaves the field absent and the hold goes on without a proposal.
 * The spend is billed to `pr-description`, failed parses included.
 */
export async function proposeDescription(deps: ProposeDescriptionDeps, state: PipelineState): Promise<void> {
  const cf = state.outputs.commentFix as CommentFixOutput | undefined;
  if (!cf || cf.verdict !== 'green') return;
  delete cf.description;
  const { prfix, logger } = deps;
  const pat = prfix.app.pat;
  const input = state.outputs.prFixInput as Partial<PrFixInput> | undefined;
  const wt = state.outputs.worktree as WorktreeContext | undefined;
  const prId = input?.pullRequestId ?? state.workItemId;
  if (!wt || !cf.headBeforeFix || !cf.headSha || cf.headSha === cf.headBeforeFix) return;
  const total = (state.outputs.cost as PipelineCostInfo | undefined)?.total ?? 0;
  if (total > prfix.app.maxCostUsdPerWi) {
    logger.warn(`fix-pr: PR ${prId} description check skipped: cost cap reached`);
    return;
  }

  const cost = createCostTracker(state);
  const tools = createToolUsageTracker(state);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deps.timeoutMs ?? PR_DESCRIPTION_TIMEOUT_MS);
  try {
    const pr = await deps.ado.getPullRequest(input?.repository ?? prfix.app.repositoryName, prId, { signal: abort.signal });
    const current = { title: pr.title, description: pr.description ?? '' };
    const prompt = buildDescriptionPrompt({
      prId,
      ...current,
      diff: await deps.git.diff(wt.path, wt.baseSha, cf.headSha),
      fixDiff: await deps.git.diff(wt.path, cf.headBeforeFix, cf.headSha),
    });
    const r = await deps.runner.run<DescriptionOutput>({
      prompt,
      label: PR_DESCRIPTION_STEP,
      schema: descriptionOutputSchema,
      model: modelFor(prfix.app, 'pr-message'),
      effort: effortFor(prfix.app, 'pr-message'),
      // No tools at all: the input is the prompt, and the text under review is author-written.
      tools: [],
      disallowedTools: [...FIX_COMMENTS_DENIED_TOOLS, 'Read', 'Grep', 'Glob', 'Skill', 'Edit', 'Write', ...STRUCTURED_OUTPUT_DENIED_TOOLS],
      cwd: wt.path,
      systemPromptAppend: deps.promptTemplate,
      maxTurns: 2,
      canUseTool: async (toolName) => ({ behavior: 'deny', message: `${toolName} is not available to the description check` }),
      signal: abort.signal,
    });
    cost.add(PR_DESCRIPTION_STEP, r.costUsd, r.usage);
    tools.add(PR_DESCRIPTION_STEP, r.toolUsage);
    cf.description = proposalFrom(r.value, current, (s) => redactPat(s, pat));
    logger.info(`fix-pr: PR ${prId} description check: ${cf.description ? 'update proposed' : 'no change'}`);
  } catch (err) {
    if (err instanceof AgentOutputParseError && err.spend) {
      cost.add(PR_DESCRIPTION_STEP, err.spend.costUsd, err.spend.usage);
      tools.add(PR_DESCRIPTION_STEP, err.spend.toolUsage);
    }
    delete cf.description;
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`fix-pr: PR ${prId} description check failed; holding without a proposal :: ${redactPat(message, pat)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Writes the approved title and description after the push. Best-effort like
 * `reply-threads`: it never throws, and `state.outputs.descriptionUpdate`
 * says what happened. It runs only when the approver asked for the update and
 * a proposal exists. The PR is read again first: text someone edited after the
 * proposal was made is left alone (`skipped`), since the proposal was an edit
 * of the older text and would overwrite theirs.
 */
export function createUpdateDescriptionStage(deps: { ado: Pick<AdoClient, 'getPullRequest'> & PullRequestUpdater }): Stage {
  return {
    name: 'update-description',
    costFree: true,
    canRun: (state) => state.outputs.commentFix !== undefined && state.outputs.pushed === true,
    async execute(state, ctx) {
      const cf = state.outputs.commentFix as CommentFixOutput | undefined;
      const proposal = cf?.description;
      if (!cf || cf.updateDescription !== true || !proposal || ctx.config.dryRun) return state;
      const input = state.outputs.prFixInput as Partial<PrFixInput> | undefined;
      const repo = input?.repository ?? ctx.config.repositoryName;
      const prId = input?.pullRequestId ?? state.workItemId;
      try {
        const pr = await deps.ado.getPullRequest(repo, prId, { signal: ctx.signal });
        if (pr.title !== proposal.basedOn.title || (pr.description ?? '') !== proposal.basedOn.description) {
          ctx.logger.warn(`update-description: the text of PR ${prId} was edited after the proposal; left as it is`);
          state.outputs.descriptionUpdate = 'skipped';
          return state;
        }
        await deps.ado.updatePullRequest(
          repo,
          prId,
          {
            ...(proposal.title !== proposal.basedOn.title ? { title: proposal.title } : {}),
            ...(proposal.description !== proposal.basedOn.description ? { description: proposal.description } : {}),
          },
          { signal: ctx.signal },
        );
        state.outputs.descriptionUpdate = 'updated';
        ctx.logger.info(`update-description: PR ${prId} title and description updated`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(`update-description: PR ${prId} not updated :: ${redactPat(msg, ctx.config.pat)}`);
        state.outputs.descriptionUpdate = 'failed';
      }
      return state;
    },
  };
}
