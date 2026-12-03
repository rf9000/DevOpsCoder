import { describe, test, expect, mock } from 'bun:test';
import { createControlHandler, startControlServer, withControlServer } from '../../src/server/control.ts';
import { DemoPortalAuth, type DemoPortalSession, type SignInStatus } from '../../src/services/demoportal-auth.ts';
import type { ProcessResult, RunProcess } from '../../src/services/process-runner.ts';
import type { PrFixStatusView, PrFixWorker, WorkerResult } from '../../src/prfix/dashboard/worker.ts';
import type { HistoryLine } from '../../src/prfix/dashboard/store.ts';
import type { OpenThread } from '../../src/prfix/threads.ts';

const SIGNIN: SignInStatus = { needed: true, reason: 'no session', checkedAt: null, login: null };

function fakeSession() {
  const started: string[] = [];
  const session: DemoPortalSession = {
    status: () => SIGNIN,
    peek: async () => {},
    ensure: async () => true,
    startLogin: async (by) => {
      started.push(by);
      return SIGNIN;
    },
  };
  return { session, started };
}

const get = (path: string) => new Request(`http://x${path}`);
const post = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://x${path}`, { method: 'POST', headers });

describe('control handler', () => {
  test('GET /status without demoPortal returns signIn null', async () => {
    const res = await createControlHandler({})(get('/status'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signIn: null, prFix: null });
  });

  test('GET /status returns the session status', async () => {
    const res = await createControlHandler({ demoPortal: fakeSession().session })(get('/status'));
    expect(await res.json()).toEqual({ signIn: SIGNIN, prFix: null });
  });

  test('POST /signin passes X-Remote-User', async () => {
    const { session, started } = fakeSession();
    const res = await createControlHandler({ demoPortal: session })(post('/signin', { 'X-Remote-User': 'alice' }));
    expect(res.status).toBe(200);
    expect(started).toEqual(['alice']);
    expect(await res.json()).toEqual({ signIn: SIGNIN });
  });

  test('POST /signin without X-Remote-User uses unknown', async () => {
    const { session, started } = fakeSession();
    await createControlHandler({ demoPortal: session })(post('/signin'));
    expect(started).toEqual(['unknown']);
  });

  test('POST /signin without demoPortal is 409', async () => {
    const res = await createControlHandler({})(post('/signin'));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'CONTINIA_AUTH_METHOD is api-token: there is no sign-in' });
  });

  test('POST /signin twice returns the login in progress', async () => {
    const runs: string[] = [];
    const run: RunProcess = async (cmd, _cwd, _env, _t, onLine) => {
      const args = cmd.slice(1).join(' ');
      runs.push(args);
      if (args.startsWith('auth login')) {
        onLine?.('Open https://microsoft.com/devicelogin and enter the code ABC123 to sign in.');
        onLine?.('  URL:  https://microsoft.com/devicelogin');
        onLine?.('  Code: ABC123');
        return new Promise<ProcessResult>(() => {});
      }
      return { exitCode: 0, stdout: '[]', stderr: '' };
    };
    const auth = new DemoPortalAuth('continia', '.', run, () => {});
    const handler = createControlHandler({ demoPortal: auth });
    const a = (await (await handler(post('/signin'))).json()) as { signIn: SignInStatus };
    const b = (await (await handler(post('/signin'))).json()) as { signIn: SignInStatus };
    expect(a.signIn.login?.userCode).toBeTruthy();
    expect(b.signIn.login?.userCode).toBe(a.signIn.login!.userCode);
    expect(runs.filter((r) => r.startsWith('auth login'))).toHaveLength(1);
  });

  test('unknown path is 404', async () => {
    const res = await createControlHandler({})(get('/nope'));
    expect(res.status).toBe(404);
  });

  test('body over 64 KB is 413', async () => {
    const server = startControlServer(0, createControlHandler({}), '127.0.0.1');
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/signin`, { method: 'POST', body: 'x'.repeat(70 * 1024) });
      expect(res.status).toBe(413);
    } finally {
      server.stop();
    }
  });
});

const PRFIX_STATUS: PrFixStatusView = {
  available: true,
  unavailableReason: null,
  repo: 'Banking',
  prs: [],
  prsAt: '2026-11-17T10:00:00.000Z',
  prsError: null,
  queue: [],
  pending: [],
  activeJob: null,
  waiting: null,
};

/** Records every call; `results` sets what each action answers. */
function fakeWorker(results: Partial<Record<'enqueue' | 'unqueue' | 'approve' | 'reject', WorkerResult>> = {}) {
  const calls: string[] = [];
  const history = [{ prId: 7, at: 'x' }] as unknown as HistoryLine[];
  const ok: WorkerResult = { ok: true };
  const worker: PrFixWorker = {
    enqueue: (prId, user) => {
      calls.push(`enqueue ${prId} ${user}`);
      return results.enqueue ?? ok;
    },
    unqueue: (prId) => {
      calls.push(`unqueue ${prId}`);
      return results.unqueue ?? ok;
    },
    requestApprove: (prId, user, opts) => {
      calls.push(`approve ${prId} ${user}${opts?.updateDescription ? ' +description' : ''}`);
      return results.approve ?? ok;
    },
    requestReject: (prId, user) => {
      calls.push(`reject ${prId} ${user}`);
      return results.reject ?? ok;
    },
    requestRetry: () => ok,
    threads: async () => ({ ok: true, threads: [] }),
    status: () => PRFIX_STATUS,
    history: () => history,
    recover: async () => {},
    expire: () => {},
    tick: () => {},
    idle: async () => {},
  };
  return { worker, calls, history };
}

const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://x${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });

describe('control handler: PR fixer', () => {
  test('status includes prFix', async () => {
    const { worker } = fakeWorker();
    const res = await createControlHandler({ prFix: worker })(get('/status'));
    expect(await res.json()).toEqual({ signIn: null, prFix: PRFIX_STATUS });
  });

  test('status with an unreadable PR-fixer store still reports sign-in', async () => {
    const { worker } = fakeWorker();
    worker.status = () => {
      throw new Error('Unexpected token in queue.json');
    };
    const res = await createControlHandler({ prFix: worker, demoPortal: fakeSession().session })(get('/status'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signIn: SIGNIN, prFix: null, prFixError: 'Unexpected token in queue.json' });
  });

  test('queue passes X-Remote-User to the worker', async () => {
    const { worker, calls } = fakeWorker();
    const res = await createControlHandler({ prFix: worker })(
      send('POST', '/queue', { repo: 'Banking', prId: 61400 }, { 'X-Remote-User': 'alice' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queue: [] });
    expect(calls).toEqual(['enqueue 61400 alice']);
  });

  test('queue without X-Remote-User records unknown', async () => {
    const { worker, calls } = fakeWorker();
    await createControlHandler({ prFix: worker })(send('POST', '/queue', { repo: 'Banking', prId: 1 }));
    expect(calls).toEqual(['enqueue 1 unknown']);
  });

  test('queue with another repo is 400', async () => {
    const { worker, calls } = fakeWorker();
    const res = await createControlHandler({ prFix: worker })(send('POST', '/queue', { repo: 'Other', prId: 1 }));
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test('queue with a bad body is 400', async () => {
    const { worker, calls } = fakeWorker();
    const handler = createControlHandler({ prFix: worker });
    for (const body of ['not json', { repo: 'Banking' }, { repo: 'Banking', prId: -1 }, { repo: 'Banking', prId: 1.5 }]) {
      expect((await handler(send('POST', '/queue', body))).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test('queue answers the worker code and error', async () => {
    const { worker } = fakeWorker({ enqueue: { ok: false, code: 409, error: 'already queued' } });
    const res = await createControlHandler({ prFix: worker })(send('POST', '/queue', { repo: 'Banking', prId: 1 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already queued' });
  });

  test('DELETE /queue/<repo>/<prId> unqueues; 404 when not queued; 400 for another repo', async () => {
    const a = fakeWorker();
    const res = await createControlHandler({ prFix: a.worker })(send('DELETE', '/queue/Banking/12'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queue: [] });
    expect(a.calls).toEqual(['unqueue 12']);

    const b = fakeWorker({ unqueue: { ok: false, code: 404, error: 'PR 12 is not queued' } });
    const missing = await createControlHandler({ prFix: b.worker })(send('DELETE', '/queue/Banking/12'));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'PR 12 is not queued' });

    const c = fakeWorker();
    expect((await createControlHandler({ prFix: c.worker })(send('DELETE', '/queue/Other/12'))).status).toBe(400);
    expect(c.calls).toEqual([]);
  });

  test('approve is 202 and passes the user; reject is 200', async () => {
    const { worker, calls } = fakeWorker();
    const handler = createControlHandler({ prFix: worker });
    const approve = await handler(send('POST', '/approve', { repo: 'Banking', prId: 5 }, { 'X-Remote-User': 'rf' }));
    expect(approve.status).toBe(202);
    const reject = await handler(send('POST', '/reject', { repo: 'Banking', prId: 6 }, { 'X-Remote-User': 'kj' }));
    expect(reject.status).toBe(200);
    expect(calls).toEqual(['approve 5 rf', 'reject 6 kj']);
  });

  test('approve passes updateDescription only when it is true, and rejects a value that is not a boolean', async () => {
    const { worker, calls } = fakeWorker();
    const handler = createControlHandler({ prFix: worker });
    const post = (extra: object) => handler(send('POST', '/approve', { repo: 'Banking', prId: 5, ...extra }, { 'X-Remote-User': 'rf' }));
    expect((await post({ updateDescription: true })).status).toBe(202);
    expect((await post({ updateDescription: false })).status).toBe(202);
    expect((await post({ updateDescription: 'yes' })).status).toBe(400);
    expect(calls).toEqual(['approve 5 rf +description', 'approve 5 rf']);
  });

  test('approve unknown PR is 404', async () => {
    const { worker } = fakeWorker({ approve: { ok: false, code: 404, error: 'PR 5 is not awaiting approval' } });
    const res = await createControlHandler({ prFix: worker })(send('POST', '/approve', { repo: 'Banking', prId: 5 }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'PR 5 is not awaiting approval' });
  });

  test('reject unknown PR is 404; approve or reject for another repo is 400', async () => {
    const { worker, calls } = fakeWorker({ reject: { ok: false, code: 404, error: 'PR 5 is not awaiting approval' } });
    const handler = createControlHandler({ prFix: worker });
    expect((await handler(send('POST', '/reject', { repo: 'Banking', prId: 5 }))).status).toBe(404);
    expect((await handler(send('POST', '/approve', { repo: 'Other', prId: 5 }))).status).toBe(400);
    expect((await handler(send('POST', '/reject', { repo: 'Other', prId: 5 }))).status).toBe(400);
    expect(calls).toEqual(['reject 5 unknown']);
  });

  test('GET /stats returns the history as jobs', async () => {
    const { worker, history } = fakeWorker();
    const res = await createControlHandler({ prFix: worker })(get('/stats'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobs: history });
  });

  test('GET /threads/<repo>/<id> returns the worker threads; 400 other repo; worker errors pass through', async () => {
    const { worker } = fakeWorker();
    const threads = [{ threadId: 3, text: '<b>hi</b>' }] as unknown as OpenThread[];
    worker.threads = async () => ({ ok: true, threads });
    const handler = createControlHandler({ prFix: worker });
    const res = await handler(get('/threads/Banking/12'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ threads });
    expect((await handler(get('/threads/Other/12'))).status).toBe(400);

    worker.threads = async () => ({ ok: false, code: 502, error: 'ado down' });
    const bad = await handler(get('/threads/Banking/12'));
    expect(bad.status).toBe(502);
    expect(await bad.json()).toEqual({ error: 'ado down' });
    worker.threads = async () => ({ ok: false, code: 404, error: 'PR 12 is not an active PR' });
    expect((await handler(get('/threads/Banking/12'))).status).toBe(404);
  });

  test('queue passes threads (trimmed, blanks omitted) and rebase to the worker', async () => {
    const { worker } = fakeWorker();
    const enqueue = mock(worker.enqueue);
    worker.enqueue = enqueue;
    const res = await createControlHandler({ prFix: worker })(
      send('POST', '/queue', {
        repo: 'Banking',
        prId: 9,
        threads: [{ threadId: 1, instruction: '  do it  ' }, { threadId: 2, instruction: '   ' }, { threadId: 3 }],
        rebase: false,
      }),
    );
    expect(res.status).toBe(200);
    expect(enqueue.mock.calls[0]).toEqual([
      9,
      'unknown',
      { threads: [{ threadId: 1, instruction: 'do it' }, { threadId: 2 }, { threadId: 3 }], rebase: false },
    ]);
  });

  test('queue with an empty threads array is a plain enqueue', async () => {
    const { worker, calls } = fakeWorker();
    await createControlHandler({ prFix: worker })(send('POST', '/queue', { repo: 'Banking', prId: 9, threads: [] }));
    expect(calls).toEqual(['enqueue 9 unknown']);
  });

  test('queue answers 400 naming the limit for bad thread choices; worker not called', async () => {
    const { worker, calls } = fakeWorker();
    const handler = createControlHandler({ prFix: worker });
    const cases: Array<[unknown[], string]> = [
      [[{ threadId: 7 }, { threadId: 7 }], 'threadId 7 is listed twice'],
      [Array.from({ length: 51 }, (_, i) => ({ threadId: i + 1 })), 'at most 50 threads'],
      [[{ threadId: 1, instruction: 'x'.repeat(2001) }], 'instruction is longer than 2000 characters'],
      [[{ threadId: 0 }], 'threadId must be a positive integer'],
    ];
    for (const [threads, message] of cases) {
      const res = await handler(send('POST', '/queue', { repo: 'Banking', prId: 1, threads }));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(message);
    }
    expect(calls).toEqual([]);
  });

  test('retry answers 202 with the trimmed instruction, null when blank; surfaces 409', async () => {
    const { worker } = fakeWorker();
    const requestRetry = mock((_p: number, _u: string, _i: string | null): WorkerResult => ({ ok: true }));
    worker.requestRetry = requestRetry;
    const handler = createControlHandler({ prFix: worker });
    const a = await handler(send('POST', '/retry', { repo: 'Banking', prId: 4, instruction: '  again  ' }, { 'X-Remote-User': 'rf' }));
    expect(a.status).toBe(202);
    expect(await a.json()).toEqual({ ok: true });
    await handler(send('POST', '/retry', { repo: 'Banking', prId: 4, instruction: '   ' }));
    await handler(send('POST', '/retry', { repo: 'Banking', prId: 4 }));
    expect(requestRetry.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([
      [4, 'rf', 'again'],
      [4, 'unknown', null],
      [4, 'unknown', null],
    ]);
    const long = await handler(send('POST', '/retry', { repo: 'Banking', prId: 4, instruction: 'x'.repeat(2001) }));
    expect(long.status).toBe(400);
    expect(requestRetry).toHaveBeenCalledTimes(3);

    worker.requestRetry = () => ({ ok: false, code: 409, error: 'already running' });
    const busy = await handler(send('POST', '/retry', { repo: 'Banking', prId: 4 }));
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: 'already running' });
    expect((await handler(send('POST', '/retry', { repo: 'Other', prId: 4 }))).status).toBe(400);
  });

  test('approve answers 409 for a red hold', async () => {
    const { worker } = fakeWorker({ approve: { ok: false, code: 409, error: 'gate is red' } });
    const res = await createControlHandler({ prFix: worker })(send('POST', '/approve', { repo: 'Banking', prId: 5 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'gate is red' });
  });

  test('a 40 KB queue body is accepted and a 70 KB one is refused', async () => {
    const { worker, calls } = fakeWorker();
    const server = startControlServer(0, createControlHandler({ prFix: worker }), '127.0.0.1');
    const post = (pad: number) =>
      fetch(`http://127.0.0.1:${server.port}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: 'Banking', prId: 1, pad: 'x'.repeat(pad) }),
      });
    try {
      expect((await post(40 * 1024)).status).toBe(200);
      expect((await post(70 * 1024)).status).toBe(413);
      expect(calls).toEqual(['enqueue 1 unknown']);
    } finally {
      server.stop();
    }
  });

  test('routes are 404 without a worker', async () => {
    const handler = createControlHandler({});
    const requests = [
      send('POST', '/retry', { repo: 'Banking', prId: 1 }),
      get('/threads/Banking/1'),
      send('POST', '/queue', { repo: 'Banking', prId: 1 }),
      send('DELETE', '/queue/Banking/1'),
      send('POST', '/approve', { repo: 'Banking', prId: 1 }),
      send('POST', '/reject', { repo: 'Banking', prId: 1 }),
      get('/stats'),
    ];
    for (const req of requests) {
      const res = await handler(req);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'PR fixer not configured' });
    }
  });

});

describe('withControlServer', () => {
  test('serves while the body runs and stops once it ends, so the process can exit', async () => {
    let port = 0;
    const result = await withControlServer(0, createControlHandler({}), async () => {
      const res = await fetch(`http://127.0.0.1:${port}/status`);
      expect(res.status).toBe(200);
      return 'done';
    }, (p) => {
      port = p;
    }, '127.0.0.1');
    expect(result).toBe('done');
    expect(port).toBeGreaterThan(0);
    await expect(fetch(`http://127.0.0.1:${port}/status`)).rejects.toThrow();
  });

  test('stops the server when the body throws', async () => {
    let port = 0;
    await expect(withControlServer(0, createControlHandler({}), async () => {
      throw new Error('loop crashed');
    }, (p) => {
      port = p;
    }, '127.0.0.1')).rejects.toThrow('loop crashed');
    await expect(fetch(`http://127.0.0.1:${port}/status`)).rejects.toThrow();
  });

  test('without a port it only runs the body', async () => {
    const onListening = mock(() => {});
    expect(await withControlServer(undefined, createControlHandler({}), async () => 1, onListening)).toBe(1);
    expect(onListening).not.toHaveBeenCalled();
  });
});
