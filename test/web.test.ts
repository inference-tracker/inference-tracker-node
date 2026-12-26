// A run per request and its user, in Express and Hono themselves, and around a function that answers a request.

import { serve } from '@hono/node-server';
import expressApp from 'express';
import { Hono } from 'hono';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as tracker from '../src/index.js';
import { userIdOf } from '../src/context.js';
import { Catcher, settle } from './harness.js';

const catcher = new Catcher();
const open: http.Server[] = [];

beforeAll(async () => {
  await catcher.start();
  tracker.init(catcher.dsn(), { background: false });
});
beforeEach(() => catcher.clear());
afterAll(async () => {
  for (const server of open) server.close();
  await catcher.stop();
});

const call = (model = 'm', extra = {}) => tracker.record({ provider: 'openai', model, status: 'ok', ...extra });

async function records() {
  await settle(20);
  await tracker.flush(5);
  return catcher.records();
}

async function listen(server: http.Server): Promise<string> {
  open.push(server);
  if (!server.listening) await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('express()', () => {
  let url: string;
  beforeAll(async () => {
    const app = expressApp();
    app.use(tracker.express());
    app.use(expressApp.json());
    app.use((req: any, _res, next) => {
      if (req.headers['x-user']) req.user = { id: Number(req.headers['x-user']) };
      next();
    });
    app.post('/review', tracker.express({ feature: 'review-contract' }), async (_req, res) => {
      call('one');
      await new Promise((r) => setTimeout(r, 5));
      call('two');
      res.write('a');
      setTimeout(() => {
        call('late');
        res.end('b');
      }, 5);
    });
    app.get('/told', (_req, res) => {
      tracker.setUser('u9', { customerId: 'acme' });
      call();
      tracker.context({ userId: 'other', runId: 'mine' }, () => call('inner'));
      tracker.record({ provider: 'fal', phase: 'finish', requestId: 'req-1', status: 'ok' });
      tracker.context({ parentProvider: 'fal', parentRequestId: 'req-9' }, () => call('child'));
      res.end();
    });
    url = await listen(http.createServer(app));
  });

  it("gives every call of a request one run, the signed-in user and the route's feature", async () => {
    await (await fetch(`${url}/review`, { method: 'POST', headers: { 'x-user': '7', 'content-type': 'application/json' }, body: '{}' })).text();
    await (await fetch(`${url}/review`, { method: 'POST' })).text();
    const all = await records();
    expect(all).toHaveLength(6);
    expect(all.slice(0, 3).map((r) => [r['gen_ai.request.model'], r.user_id, r.feature])).toEqual([['one', '7', 'review-contract'], ['two', '7', 'review-contract'], ['late', '7', 'review-contract']]);
    expect(new Set(all.slice(0, 3).map((r) => r.task_id)).size).toBe(1);
    expect(all[3].user_id).toBeUndefined();
    expect(all[3].task_id).not.toBe(all[0].task_id);
  });

  it('setUser() wins, a block wins over both, and what started elsewhere gets no run of this request', async () => {
    await fetch(`${url}/told`, { headers: { 'x-user': '7' } });
    const [plain, inner, finish, child] = await records();
    expect(plain).toMatchObject({ user_id: 'u9', customer_id: 'acme' });
    expect(plain.feature).toBeUndefined();
    expect(inner).toMatchObject({ user_id: 'other', task_id: 'mine' });
    expect(inner.customer_id).toBeUndefined();
    expect(finish.task_id).toBeUndefined();
    expect(child.task_id).toBeUndefined();
    expect(child.user_id).toBe('u9');
  });
});

describe('hono()', () => {
  it('reads the user the app set, for streamed answers too', async () => {
    const app = new Hono<{ Variables: { user: { id: string }; jwtPayload: { sub: string } } }>();
    app.use(tracker.hono());
    app.use(async (c, next) => {
      if (c.req.header('x-jwt')) c.set('jwtPayload', { sub: 'jwt-user' });
      else c.set('user', { id: 'u1' });
      await next();
    });
    app.get('/', (c) => {
      call();
      return c.body(
        new ReadableStream({
          async start(controller) {
            await new Promise((r) => setTimeout(r, 5));
            call('late');
            controller.close();
          },
        }),
      );
    });
    app.get('/feature', tracker.hono({ feature: 'answer-question' }), (c) => {
      call();
      return c.text('ok');
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as http.Server;
    await new Promise((r) => setTimeout(r, 20));
    const url = await listen(server);
    await (await fetch(`${url}/`)).text();
    await (await fetch(`${url}/feature`, { headers: { 'x-jwt': '1' } })).text();
    const all = await records();
    expect(all.map((r) => [r.user_id, r.feature])).toEqual([['u1', undefined], ['u1', undefined], ['jwt-user', 'answer-question']]);
    expect(all[0].task_id).toBe(all[1].task_id);
  });
});

describe('route()', () => {
  it('sends what it recorded before answering, and keeps the arguments and the answer', async () => {
    const POST = tracker.route(
      async (request: Request, context: { params: Promise<{ id: string }> }) => {
        call();
        return new Response((await context.params).id + request.method);
      },
      { feature: 'review-contract', user: (request) => request.headers.get('x-user') },
    );
    const answer = await POST(new Request('http://x.test', { method: 'POST', headers: { 'x-user': 'u1' } }), { params: Promise.resolve({ id: 'c1' }) });
    expect(await answer.text()).toBe('c1POST');
    expect(catcher.records()).toMatchObject([{ user_id: 'u1', feature: 'review-contract' }]); // without a flush of ours
  });

  it('an async user is found in time for the record', async () => {
    const GET = tracker.route(
      async () => {
        await new Promise((done) => setTimeout(done, 10));
        call();
      },
      { user: async () => ({ sub: 'auth0|1' }) },
    );
    await (GET as (r?: unknown) => Promise<void>)();
    expect(catcher.records()).toMatchObject([{ user_id: 'auth0|1' }]);
  });

  it('a user function that throws, a handler that throws, and one that is not a function', async () => {
    const bad = tracker.route(
      () => {
        call();
        return 'fine';
      },
      {
        user: () => {
          throw new Error('no session');
        },
      },
    );
    expect(bad()).toBe('fine');
    const throws = tracker.route(() => {
      throw new Error("the app's own");
    });
    expect(() => throws()).toThrow("the app's own");
    expect(tracker.route(undefined as never)).toBeUndefined();
    await records();
  });

  it('on Vercel, the function is kept until the records are sent', async () => {
    catcher.clear();
    const waits: Promise<unknown>[] = [];
    const key = Symbol.for('@vercel/request-context');
    (globalThis as any)[key] = { get: () => ({ waitUntil: (p: Promise<unknown>) => waits.push(p) }) };
    try {
      const GET = tracker.route(() => {
        call('one');
        call('two');
      });
      GET();
      expect(waits).toHaveLength(1); // one wait for both
      await waits[0];
      expect(catcher.records()).toHaveLength(2);
    } finally {
      delete (globalThis as any)[key];
    }
  });
});

describe('ids', () => {
  it('are found in what sign-in gives', () => {
    expect([userIdOf('u1'), userIdOf(5), userIdOf({ sub: 'a|1' }), userIdOf({ email: 'a@acme.test' }), userIdOf(null), userIdOf(true), userIdOf({ _id: { toString: () => '65f' } })]).toEqual(['u1', '5', 'a|1', undefined, undefined, undefined, '65f']);
  });

  it('setUser() outside a request does nothing', () => {
    tracker.setUser('u1');
    expect(tracker.current().userId).toBeUndefined();
  });
});

describe('without a key', () => {
  it('requests go through untouched', async () => {
    vi.resetModules();
    const saved = (globalThis as any)[Symbol.for('inference-tracker.state')];
    delete (globalThis as any)[Symbol.for('inference-tracker.state')];
    try {
      const off = await import('../src/index.js');
      let nexts = 0;
      off.express()({}, {}, () => nexts++);
      await off.hono()({}, async () => void nexts++);
      expect(off.route((a: number) => a + 1)(1)).toBe(2);
      expect(nexts).toBe(2);
      off.output('a', { text: 'x', runId: 'r' });
      off.setUser('u');
    } finally {
      (globalThis as any)[Symbol.for('inference-tracker.state')] = saved;
    }
  });
});
