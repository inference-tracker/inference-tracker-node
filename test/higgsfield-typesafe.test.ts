import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TypeSafeClient, noul } from '@typesafe-ai/sdk';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();
const polls = new Map<string, number>();

beforeAll(async () => {
  await net.start();
  await catcher.start();
  net.route((r) => {
    if (r.host === 'api.higgsfield.ai') {
      const status = /^\/requests\/([^/]+)\/status$/.exec(r.path);
      if (status) {
        const n = (polls.get(status[1]) ?? 0) + 1;
        polls.set(status[1], n);
        const done = status[1].includes('nsfw') ? 'nsfw' : status[1].includes('failed') ? 'failed' : 'completed';
        const error = done === 'failed' ? 'The generation  failed.' : undefined;
        return { json: { request_id: status[1], status: n < 2 ? 'in_progress' : done, error, video: n < 2 || done !== 'completed' ? undefined : { url: 'https://cdn.example/secret.mp4' } } };
      }
      if (r.method === 'POST') {
        if (r.json().prompt === 'refused') return { status: 422, json: { detail: 'Duration must be 5 or 10.' } };
        const id = r.json().prompt === 'nsfw' ? 'hf-nsfw' : r.json().prompt === 'failed' ? 'hf-failed' : 'hf-1';
        return { json: { request_id: id, status: 'queued', status_url: `https://api.higgsfield.ai/requests/${id}/status` } };
      }
    }
    if (r.host === 'api.typesafe.ai' && r.path === '/v1/systemone' && r.json()?.state === 'over quota') return { status: 429, json: { error: { code: 'rate_limited', message: 'Too many requests.' } } };
    if (r.host === 'api.typesafe.ai' && r.path === '/v1/systemone') {
      return { json: { answers: { billing: { noul: 'yes', reason: 'secret' } }, model: 'systemone-1', usage: { input_tokens: 812, output_tokens: 33 } }, headers: { 'x-typesafe-request-id': 'ts-1' } };
    }
    return undefined;
  });
  tracker.init(catcher.dsn(), { repo: 'acme/app', background: false });
});

afterAll(async () => {
  await net.stop();
  await catcher.stop();
});

beforeEach(() => catcher.clear());

async function records() {
  await settle(100);
  expect(await tracker.flush(5)).toBe(true);
  return catcher.records();
}

// The way an app calls Higgsfield's REST API with fetch: submit, then poll the status address until it ends.
async function higgsfield(model: string, input: Record<string, unknown>) {
  const headers = { Authorization: 'Key id:secret', 'Content-Type': 'application/json' };
  let req = await (await fetch(`https://api.higgsfield.ai/${model}`, { method: 'POST', headers, body: JSON.stringify(input) })).json();
  while (req.status === 'queued' || req.status === 'in_progress') req = await (await fetch(req.status_url ?? `https://api.higgsfield.ai/requests/${req.request_id}/status`, { headers })).json();
  return req;
}

describe('Higgsfield', () => {
  it('records the submit as a start and the completed status as the finish', async () => {
    await tracker.context({ userId: 'u9', taskId: 'job-hf' }, () => higgsfield('kling-video/v2.1/pro/image-to-video', { prompt: 'secret', duration: 10, resolution: '1080p' }));
    const recs = await records();
    expect(recs).toHaveLength(2);
    const [start, finish] = [recs.find((r) => r.phase === 'start'), recs.find((r) => r.phase === 'finish')];
    expect(start).toMatchObject({ 'gen_ai.provider.name': 'higgsfield', 'gen_ai.request.model': 'kling-video/v2.1/pro/image-to-video', 'gen_ai.response.id': 'hf-1', user_id: 'u9', task_id: 'job-hf', settings: { duration: 10, resolution: '1080p' } });
    expect(finish).toMatchObject({ 'gen_ai.response.id': 'hf-1', status: 'ok', user_id: 'u9' });
    expect(JSON.stringify(recs)).not.toContain('secret');
  });

  it('records a moderated request as an error', async () => {
    await higgsfield('soul/standard', { prompt: 'nsfw' });
    const finish = (await records()).find((r) => r.phase === 'finish');
    expect(finish).toMatchObject({ status: 'error', 'error.type': 'nsfw' });
  });

  it('records a failed request and a refused submit with their messages', async () => {
    await higgsfield('soul/standard', { prompt: 'failed' });
    await higgsfield('soul/standard', { prompt: 'refused', duration: 7 }).catch(() => undefined);
    const recs = await records();
    expect(recs.find((r) => r.phase === 'finish')).toMatchObject({ status: 'error', 'error.type': 'failed', 'error.message': 'The generation failed.' });
    expect(recs.find((r) => r.phase === 'call')).toMatchObject({ status: 'error', 'error.type': 'http_422', 'error.message': 'Duration must be 5 or 10.', settings: { duration: 7 } });
  });
});

describe('TypeSafe', () => {
  it('records systemOne with its tokens and request id', async () => {
    const client = new TypeSafeClient({ apiKey: 'ts-fake' });
    await tracker.context({ userId: 'u10', callName: 'triage' }, () => client.systemOne({ state: 'secret message', questions: { billing: noul('Is this about billing?') } }));
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'typesafe', 'gen_ai.request.model': 'systemone-1', 'gen_ai.response.id': 'ts-1', user_id: 'u10', call_name: 'triage', units: { input_tokens: 812, output_tokens: 33 } });
    expect(JSON.stringify(rec)).not.toContain('secret');
  });

  it('records a refused call with its code and message', async () => {
    const client = new TypeSafeClient({ apiKey: 'ts-fake', maxRetries: 0 } as any);
    await expect(client.systemOne({ state: 'over quota', questions: { billing: noul('Is this about billing?') } })).rejects.toThrow();
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'error', 'error.type': 'rate_limited', 'error.message': 'Too many requests.' });
  });
});
