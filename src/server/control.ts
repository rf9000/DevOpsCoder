import { z } from 'zod';
import type { PrFixWorker, WorkerResult } from '../prfix/dashboard/worker.ts';
import type { DemoPortalSession } from '../services/demoportal-auth.ts';

/**
 * Internal control API for the monitor dashboard. No authentication: it is
 * reached only over the compose network, and the monitor checks roles first.
 */
export interface ControlDeps {
  /** DemoPortal's Azure AD session; absent with an API token (no sign-in from the dashboard). */
  demoPortal?: DemoPortalSession;
  /** The dashboard's fix-pr worker; absent outside the watcher. */
  prFix?: PrFixWorker;
}

/** `repo` is there for shape-compatibility with the monitor's `PrQueueLink`; it must be the configured repository. */
const prBody = z.object({ repo: z.string().min(1), prId: z.number().int().positive() });

const MAX_INSTRUCTION_CHARS = 2000;
const MAX_THREADS = 50;

const instructionField = z
  .string()
  .max(MAX_INSTRUCTION_CHARS, `instruction is longer than ${MAX_INSTRUCTION_CHARS} characters`);

const queueBody = prBody.extend({
  threads: z
    .array(
      z.object({
        threadId: z.number().int().positive('threadId must be a positive integer'),
        instruction: instructionField.optional(),
      }),
    )
    .max(MAX_THREADS, `at most ${MAX_THREADS} threads`)
    .optional(),
  rebase: z.boolean().optional(),
});

const retryBody = prBody.extend({ instruction: instructionField.optional() });

const approveBody = prBody.extend({ updateDescription: z.boolean().optional() });

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

const user = (req: Request): string => req.headers.get('x-remote-user') || 'unknown';

const wrongRepo = (repo: string, configured: string): Response =>
  json({ error: `repo '${repo}' is not the configured repository '${configured}'` }, 400);

export function createControlHandler(deps: ControlDeps): (req: Request) => Promise<Response> {
  /** `{ repo, prId }` from the body, or the 400 to answer. */
  const readPr = async <S extends typeof prBody>(
    req: Request,
    worker: PrFixWorker,
    schema: S,
  ): Promise<{ prId: number; data: z.infer<S> } | Response> => {
    const parsed = schema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const bodyShape = issue === undefined || issue.path.length === 0 || ['repo', 'prId'].includes(String(issue.path[0]));
      return json(
        { error: bodyShape ? 'body must be { repo: string, prId: positive integer }' : issue.message },
        400,
      );
    }
    const configured = worker.status().repo;
    if (parsed.data.repo !== configured) return wrongRepo(parsed.data.repo, configured);
    return { prId: parsed.data.prId, data: parsed.data };
  };

  const answer = (result: WorkerResult, ok: () => Response): Response =>
    result.ok ? ok() : json({ error: result.error }, result.code);

  /** The PR-fixer routes; null when the request is not one of them. */
  const prFixRoute = async (req: Request, pathname: string): Promise<Response | null> => {
    const del = pathname.match(/^\/queue\/([^/]+)\/(\d+)$/);
    const threadsPath = pathname.match(/^\/threads\/([^/]+)\/(\d+)$/);
    const isRoute =
      (req.method === 'POST' && ['/queue', '/retry', '/approve', '/reject'].includes(pathname)) ||
      (req.method === 'GET' && (pathname === '/stats' || threadsPath !== null)) ||
      (req.method === 'DELETE' && del !== null);
    if (!isRoute) return null;
    const worker = deps.prFix;
    if (!worker) return json({ error: 'PR fixer not configured' }, 404);

    // Every finished fix-pr job, newest first.
    if (pathname === '/stats') return json({ jobs: worker.history() });

    // The PR's open comment threads, as data (no HTML or markdown processing here).
    if (threadsPath) {
      const repo = decodeURIComponent(threadsPath[1]!);
      const configured = worker.status().repo;
      if (repo !== configured) return wrongRepo(repo, configured);
      const result = await worker.threads(Number(threadsPath[2]));
      return result.ok ? json({ threads: result.threads }) : json({ error: result.error }, result.code);
    }

    if (del) {
      const repo = decodeURIComponent(del[1]!);
      const configured = worker.status().repo;
      if (repo !== configured) return wrongRepo(repo, configured);
      return answer(worker.unqueue(Number(del[2])), () => json({ queue: worker.status().queue }));
    }

    if (pathname === '/queue') {
      const pr = await readPr(req, worker, queueBody);
      if (pr instanceof Response) return pr;
      const chosen = pr.data.threads ?? [];
      const seen = new Set<number>();
      for (const t of chosen) {
        if (seen.has(t.threadId)) return json({ error: `threadId ${t.threadId} is listed twice` }, 400);
        seen.add(t.threadId);
      }
      // No threads (absent or empty) is the rebase-only job.
      const result =
        chosen.length === 0
          ? worker.enqueue(pr.prId, user(req))
          : worker.enqueue(pr.prId, user(req), {
              threads: chosen.map((t) => {
                const instruction = t.instruction?.trim();
                return instruction ? { threadId: t.threadId, instruction } : { threadId: t.threadId };
              }),
              ...(pr.data.rebase === undefined ? {} : { rebase: pr.data.rebase }),
            });
      return answer(result, () => json({ queue: worker.status().queue }));
    }

    if (pathname === '/retry') {
      const pr = await readPr(req, worker, retryBody);
      if (pr instanceof Response) return pr;
      const instruction = pr.data.instruction?.trim() || null;
      return answer(worker.requestRetry(pr.prId, user(req), instruction), () => json({ ok: true }, 202));
    }

    if (pathname === '/approve') {
      const pr = await readPr(req, worker, approveBody);
      if (pr instanceof Response) return pr;
      // The push runs ahead of queued jobs but not at once: accepted, not done.
      const opts = { updateDescription: pr.data.updateDescription === true };
      return answer(worker.requestApprove(pr.prId, user(req), opts), () => json({ ok: true }, 202));
    }

    const pr = await readPr(req, worker, prBody);
    if (pr instanceof Response) return pr;
    return answer(worker.requestReject(pr.prId, user(req)), () => json({ ok: true }));
  };

  const route = async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);

    if (req.method === 'GET' && pathname === '/status') {
      const signIn = deps.demoPortal?.status() ?? null;
      // The PR fixer reads its store files here; a corrupt or unreadable one
      // must not take the sign-in card down with it.
      try {
        return json({ signIn, prFix: deps.prFix?.status() ?? null });
      } catch (err) {
        return json({ signIn, prFix: null, prFixError: err instanceof Error ? err.message : String(err) });
      }
    }

    // Starts `continia auth login` (device code); the code to enter comes back here and in /status.
    if (req.method === 'POST' && pathname === '/signin') {
      if (!deps.demoPortal) return json({ error: 'CONTINIA_AUTH_METHOD is api-token: there is no sign-in' }, 409);
      return json({ signIn: await deps.demoPortal.startLogin(user(req)) });
    }

    const prFix = await prFixRoute(req, pathname);
    if (prFix) return prFix;

    return json({ error: 'not found' }, 404);
  };
  return async (req) => {
    try {
      return await route(req);
    } catch (err) {
      if (err instanceof URIError) return json({ error: 'bad path encoding' }, 400);
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };
}

/** Port 0 picks a free port (tests). `hostname` defaults to every interface (the compose network). */
export function startControlServer(
  port: number,
  handler: (req: Request) => Promise<Response>,
  hostname?: string,
): { port: number; stop(): void } {
  const server = Bun.serve({ port, ...(hostname ? { hostname } : {}), fetch: handler, maxRequestBodySize: 64 * 1024 });
  return { port: server.port ?? port, stop: () => void server.stop(true) };
}

/**
 * Serves the control API while `body` runs (the watcher loop), then stops it:
 * a live server would keep the process from exiting after SIGTERM. Without a
 * port it only runs `body`.
 */
export async function withControlServer<T>(
  port: number | undefined,
  handler: (req: Request) => Promise<Response>,
  body: () => Promise<T>,
  onListening?: (port: number) => void,
  hostname?: string,
): Promise<T> {
  if (port === undefined) return body();
  const server = startControlServer(port, handler, hostname);
  onListening?.(server.port);
  try {
    return await body();
  } finally {
    server.stop();
  }
}
