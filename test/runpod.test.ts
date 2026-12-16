// RunPod serverless endpoints: runpod-sdk's Endpoint and plain fetch, with RunPod's servers stood in by a fake that
// answers as its operation reference shows (docs.runpod.io/serverless/endpoints/operation-reference). Nothing here
// calls RunPod.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import https from 'node:https';
import runpodSdk from 'runpod-sdk';
import OpenAI from 'openai6';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();
const ENDPOINT = 'abc123xyz';
const BASE = `https://api.runpod.ai/v2/${ENDPOINT}`;
const BODY = { input: { prompt: 'my kid at the beach', image: 'https://cdn.example.com/in.png' }, policy: { executionTimeout: 900000, lowPriority: false } };
const DONE = { status: 'COMPLETED', delayTime: 824, executionTime: 3391, output: { image: 'https://cdn.example.com/out.png' } };

let n = 0;
let statuses: Record<string, unknown>[] = [];
let runsync: Record<string, unknown> = DONE;
let send: { status: number; json: unknown } | null = null;

beforeAll(async () => {
  await net.start();
  await catcher.start();
  net.route((r) => {
    if (r.host !== 'api.runpod.ai') return undefined;
    const path = r.path.split('?')[0];
    const prefix = `/v2/${ENDPOINT}/`;
    if (!path.startsWith(prefix)) return undefined;
    const [op, job] = path.slice(prefix.length).split('/');
    if (op === 'openai') {
      return { json: { id: 'chatcmpl-rp1', object: 'chat.completion', created: 1, model: 'acme/llm-8b', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } } };
    }
    if (r.method === 'POST' && (op === 'run' || op === 'runsync') && !job) {
      if (send) return send;
      n += 1;
      return op === 'run' ? { json: { id: `job-${n}`, status: 'IN_QUEUE' } } : { json: { id: `sync-job-${n}`, ...runsync } };
    }
    if (r.method === 'GET' && ['status', 'status-sync', 'stream'].includes(op) && job) {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      return { json: { id: job, ...status } };
    }
    if (r.method === 'POST' && op === 'cancel' && job) return { json: { id: job, status: 'CANCELLED' } };
    if (r.method === 'GET' && op === 'health') return { json: { jobs: { completed: 1 }, workers: { idle: 1 } } };
    return { status: 404, json: { error: 'not found' } };
  });
  tracker.init(catcher.dsn(), { repo: 'acme/app', background: false });
});

afterAll(async () => {
  await net.stop();
  await catcher.stop();
});

beforeEach(() => {
  catcher.clear();
  statuses = [{ status: 'IN_QUEUE' }, { status: 'IN_PROGRESS' }, DONE];
  runsync = DONE;
  send = null;
});

async function records() {
  await settle(100);
  expect(await tracker.flush(5)).toBe(true);
  return catcher.records();
}

const phases = (recs: any[]) => recs.map((r) => [r.phase, r['gen_ai.request.model'] ?? null, r['gen_ai.response.id'] ?? null, r.status ?? null, r['error.type'] ?? null]);
const headers = { Authorization: 'Bearer rpa_fake', 'Content-Type': 'application/json' };

/** What an app does with fetch: send the job, then ask its status until it ends. */
async function appFlow() {
  const job = await (await fetch(`${BASE}/run`, { method: 'POST', headers, body: JSON.stringify(BODY) })).json();
  for (;;) {
    const status = await (await fetch(`${BASE}/status/${job.id}`, { headers })).json();
    if (status.status !== 'IN_QUEUE' && status.status !== 'IN_PROGRESS') return status;
  }
}

describe('RunPod over fetch', () => {
  it("records /run and its status as a start and a finish with the job's times", async () => {
    const out = await tracker.context({ userId: 'u1', taskId: 't1' }, appFlow);
    expect(out.output).toEqual(DONE.output); // the app reads RunPod's answer, unchanged
    const recs = await records();
    expect(phases(recs)).toEqual([
      ['start', ENDPOINT, 'job-1', null, null],
      ['finish', ENDPOINT, 'job-1', 'ok', null],
    ]);
    const [start, finish] = recs;
    expect(start).toMatchObject({ 'gen_ai.provider.name': 'runpod', settings: { executionTimeout: 900000, lowPriority: false }, user_id: 'u1', task_id: 't1' });
    expect(finish).toMatchObject({ units: { delay_seconds: 0.824, execution_seconds: 3.391 }, user_id: 'u1', task_id: 't1' });
    expect(JSON.stringify(recs)).not.toContain('kid');
    expect(JSON.stringify(recs)).not.toContain('cdn.example.com');
  });

  it('records a /runsync answered with the result as one call, and a failed one with its message', async () => {
    await fetch(`${BASE}/runsync`, { method: 'POST', headers, body: JSON.stringify(BODY) });
    runsync = { status: 'FAILED', error: 'handler raised: bad   input' };
    await fetch(`${BASE}/runsync`, { method: 'POST', headers, body: JSON.stringify(BODY) });
    const recs = await records();
    expect(recs.map((r) => [r.phase, r.status, r['error.type'] ?? null, r['error.message'] ?? null])).toEqual([
      ['call', 'ok', null, null],
      ['call', 'error', 'failed', 'handler raised: bad input'],
    ]);
    expect(recs[0].units).toEqual({ delay_seconds: 0.824, execution_seconds: 3.391 });
  });

  it('finishes a /runsync still running by its status, and timed-out and cancelled jobs with a code', async () => {
    runsync = { status: 'IN_PROGRESS' };
    statuses = [{ status: 'FAILED', error: 'CUDA out of   memory', delayTime: 10, executionTime: 2000 }];
    const job = await (await fetch(`${BASE}/runsync?wait=1000`, { method: 'POST', headers, body: JSON.stringify(BODY) })).json();
    await fetch(`${BASE}/status-sync/${job.id}?wait=60000`, { headers });
    statuses = [{ status: 'TIMED_OUT' }];
    const a = (await (await fetch(`${BASE}/run`, { method: 'POST', headers, body: JSON.stringify(BODY) })).json()).id;
    await fetch(`${BASE}/status/${a}`, { headers });
    const b = (await (await fetch(`${BASE}/run`, { method: 'POST', headers, body: JSON.stringify(BODY) })).json()).id;
    await fetch(`${BASE}/cancel/${b}`, { method: 'POST', headers });
    await fetch(`${BASE}/status/${b}`, { headers }); // asked again after it ended: nothing more
    const recs = await records();
    expect(recs.map((r) => [r.phase, r['gen_ai.response.id'], r.status ?? null, r['error.type'] ?? null, r['error.message'] ?? null])).toEqual([
      ['start', job.id, null, null, null],
      ['finish', job.id, 'error', 'failed', 'CUDA out of memory'],
      ['start', a, null, null, null],
      ['finish', a, 'error', 'timed_out', null],
      ['start', b, null, null, null],
      ['finish', b, 'error', 'cancelled', null],
    ]);
    expect(recs[1].units).toEqual({ delay_seconds: 0.01, execution_seconds: 2 });
  });

  it('records a refused /run as one failed call with its message, and one without an answer with the error', async () => {
    send = { status: 401, json: { error: 'Unauthorized' } };
    expect((await fetch(`${BASE}/run`, { method: 'POST', headers, body: JSON.stringify(BODY) })).status).toBe(401);
    net.route((r) => (r.path.startsWith('/v2/hangs/') ? { hangUp: true } : undefined));
    await expect(fetch('https://api.runpod.ai/v2/hangs/run', { method: 'POST', headers, body: JSON.stringify(BODY) })).rejects.toThrow();
    const recs = await records();
    expect(phases(recs)).toEqual([
      ['call', ENDPOINT, null, 'error', 'http_401'],
      ['call', 'hangs', null, 'error', expect.any(String)],
    ]);
    expect(recs[0]['error.message']).toBe('Unauthorized');
    expect(recs[1]['error.message']).toEqual(expect.any(String));
  });

  it('gives a job sent elsewhere and seen ended here one finish, and leaves other paths alone', async () => {
    statuses = [{ status: 'IN_PROGRESS' }, DONE];
    await tracker.context({ userId: 'u1' }, async () => {
      for (let i = 0; i < 3; i++) await fetch(`${BASE}/status/job-from-a-worker`, { headers }); // running, ended, asked again
      await fetch(`${BASE}/cancel/other-job`, { method: 'POST', headers });
    });
    await fetch(`${BASE}/health`, { headers });
    const recs = await records();
    expect(phases(recs)).toEqual([
      ['finish', ENDPOINT, 'job-from-a-worker', 'ok', null],
      ['finish', ENDPOINT, 'other-job', 'error', 'cancelled'],
    ]);
    expect(recs[0]).toMatchObject({ user_id: 'u1', units: { delay_seconds: 0.824, execution_seconds: 3.391 } });
    expect(recs[0].started_at).toEqual(expect.any(Number));
    expect(recs[1]).not.toHaveProperty('started_at');
  });
});

describe('runpod-sdk', () => {
  it("records an Endpoint's run and status, and runSync, with nothing wrapped", async () => {
    const endpoint = runpodSdk('rpa_fake').endpoint(ENDPOINT)!;
    await tracker.context({ userId: 'u2' }, async () => {
      const { id } = await endpoint.run(BODY);
      let state: any = await endpoint.status(id as string);
      while (!['COMPLETED', 'FAILED'].includes(state.status)) state = await endpoint.status(id as string);
      expect((state as any).output).toEqual(DONE.output);
      expect(((await endpoint.runSync(BODY)) as any).output).toEqual(DONE.output);
    });
    const recs = await records();
    expect(recs.map((r) => [r.phase, r.status ?? null, r.user_id])).toEqual([
      ['start', null, 'u2'],
      ['finish', 'ok', 'u2'],
      ['call', 'ok', 'u2'],
    ]);
    expect(recs[0]['gen_ai.response.id']).toBe(recs[1]['gen_ai.response.id']);
  });
});

describe('runpod.webhook() and runpod.inside()', () => {
  it('finishes a job sent here or elsewhere', async () => {
    const job = await tracker.context({ userId: 'u1' }, async () => (await fetch(`${BASE}/run`, { method: 'POST', headers, body: JSON.stringify({ ...BODY, webhook: 'https://app.example.com/hook' }) })).json());
    expect(tracker.runpod.webhook({ id: job.id, ...DONE })).toBe(true);
    expect(tracker.runpod.webhook({ id: 'job-elsewhere', status: 'FAILED', error: 'boom' }, { model: ENDPOINT })).toBe(true);
    expect(tracker.runpod.webhook({ id: 'x', status: 'IN_PROGRESS' })).toBe(false);
    expect(tracker.runpod.webhook('not a body')).toBe(false);
    const recs = await records();
    expect(recs.slice(1).map((r) => [r.phase, r['gen_ai.request.model'], r['gen_ai.response.id'], r.status, r['error.type'] ?? null, r['error.message'] ?? null, r.user_id ?? null])).toEqual([
      ['finish', ENDPOINT, job.id, 'ok', null, null, 'u1'],
      ['finish', ENDPOINT, 'job-elsewhere', 'error', 'failed', 'boom', null],
    ]);
  });

  it("makes the job the parent, and with end: true records the job's end in the worker", async () => {
    process.env.RUNPOD_ENDPOINT_ID = ENDPOINT;
    try {
      await tracker.runpod.inside({ id: 'job-1', input: {} }, async () => {
        expect(tracker.current()).toMatchObject({ parentProvider: 'runpod', parentRequestId: 'job-1' });
      }, { end: true });
      await expect(tracker.runpod.inside({ id: 'job-2' }, async () => {
        throw new RangeError('bad   input');
      }, { end: true })).rejects.toThrow(RangeError);
      tracker.runpod.inside({ id: 'job-3' }, () => undefined); // without end: nothing
      expect(tracker.runpod.inside(null, () => tracker.current().parentRequestId)).toBeUndefined();
    } finally {
      delete process.env.RUNPOD_ENDPOINT_ID;
    }
    const recs = await records();
    expect(phases(recs)).toEqual([
      ['finish', ENDPOINT, 'job-1', 'ok', null],
      ['finish', ENDPOINT, 'job-2', 'error', 'RangeError'],
    ]);
    expect(recs[1]['error.message']).toBe('bad input');
    expect(recs[0].units.execution_seconds).toEqual(expect.any(Number));
    expect(recs[0]).not.toHaveProperty('parent_request_id');
  });
});

describe("RunPod's OpenAI-compatible route", () => {
  it('is a runpod call with the model as sent and the endpoint id', async () => {
    const client = new OpenAI({ baseURL: `${BASE}/openai/v1`, apiKey: 'rpa_fake' });
    await tracker.context({ userId: 'u1' }, () => client.chat.completions.create({ model: 'acme/llm-8b', messages: [{ role: 'user', content: 'hi' }] }));
    const [rec, ...rest] = await records();
    expect(rest).toHaveLength(0);
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'runpod', phase: 'call', 'gen_ai.request.model': 'acme/llm-8b', 'gen_ai.response.id': 'chatcmpl-rp1', user_id: 'u1', settings: { runpod_endpoint: ENDPOINT }, units: { input_tokens: 12, output_tokens: 3 } });
  });
});

describe('over node:https (what axios uses)', () => {
  function request(method: string, path: string, body?: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const req = https.request(`${BASE}${path}`, { method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  it('records a job sent to /run, with its user, and its runsync calls', async () => {
    await tracker.context({ userId: 'user-1', taskId: 'cover-1' }, async () => {
      await request('POST', '/run', BODY);
      runsync = DONE;
      await request('POST', '/runsync', BODY);
    });
    const recs = await records();
    expect(phases(recs)).toEqual([
      ['start', ENDPOINT, expect.stringMatching(/^job-/), null, null],
      ['call', ENDPOINT, expect.stringMatching(/^sync-job-/), 'ok', null],
    ]);
    expect(recs.every((r: any) => r.user_id === 'user-1' && r.task_id === 'cover-1')).toBe(true);
  });
});
