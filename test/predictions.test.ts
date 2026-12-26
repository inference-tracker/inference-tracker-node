// eachlabs and Pruna over fetch, with their servers stood in by a fake that answers as their docs show. Nothing
// here calls either.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle, type FakeResponse } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();
let n = 0;
let statuses: Record<string, unknown>[] = [];
let submit: FakeResponse | null = null;

beforeAll(async () => {
  await net.start();
  await catcher.start();
  net.route((r) => {
    if (r.host === 'api.eachlabs.ai') {
      if (r.method === 'POST' && r.path === '/v1/prediction') return submit ?? { json: { status: 'success', message: 'Prediction created successfully', predictionID: `pred-${++n}` } };
      const m = /^\/v1\/prediction\/([^/]+)$/.exec(r.path);
      if (r.method === 'GET' && m) return { json: { id: m[1], ...(statuses.length > 1 ? statuses.shift()! : statuses[0]) } };
    }
    if (r.host === 'api.pruna.ai') {
      if (r.method === 'POST' && r.path === '/v1/predictions') {
        if (submit) return submit;
        if (r.headers['try-sync'] === 'true') return { status: 201, json: { status: 'succeeded', generation_url: 'https://api.pruna.ai/v1/predictions/delivery/x.mp4', metadata: {} } };
        const id = `pr-${++n}`;
        return { json: { id, model: r.headers.model, get_url: `https://api.pruna.ai/v1/predictions/status/${id}` } };
      }
      const m = /^\/v1\/predictions\/status\/([^/]+)$/.exec(r.path);
      if (r.method === 'GET' && m) return { json: statuses.length > 1 ? statuses.shift()! : statuses[0] };
    }
    return undefined;
  });
  tracker.init(catcher.dsn(), { repo: 'acme/app', background: false });
});

afterAll(async () => {
  await net.stop();
  await catcher.stop();
});

beforeEach(() => {
  catcher.clear();
  submit = null;
});

async function records() {
  await settle(100);
  expect(await tracker.flush(5)).toBe(true);
  return catcher.records();
}

const row = (r: any) => [r.phase, r['gen_ai.request.model'] ?? null, r['gen_ai.response.id'] ?? null, r.status ?? null, r['error.type'] ?? null, r['error.message'] ?? null];

describe('eachlabs', () => {
  const input = { prompt: 'my kid at the beach', video: 'https://cdn.example.com/in.mp4', resolution: '1080p', duration: 5 };
  async function flow() {
    const { predictionID } = await (await fetch('https://api.eachlabs.ai/v1/prediction', { method: 'POST', headers: { 'X-API-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'p-video-upscale', version: '1.0.0', input }) })).json();
    for (;;) {
      const s = await (await fetch(`https://api.eachlabs.ai/v1/prediction/${predictionID}`, { headers: { 'X-API-Key': 'k' } })).json();
      if (!['created', 'processing'].includes(s.status)) return predictionID;
    }
  }

  it('records a create and its poll as a start and a finish with the cost', async () => {
    statuses = [{ status: 'created' }, { status: 'processing' }, { status: 'success', output: 'https://cdn.example.com/out.mp4', metrics: { predict_time: 41.2, cost: 0.1617 } }];
    const id = await tracker.context({ userId: 'u1' }, flow);
    const recs = await records();
    expect(recs.map(row)).toEqual([
      ['start', 'p-video-upscale', id, null, null, null],
      ['finish', 'p-video-upscale', id, 'ok', null, null],
    ]);
    expect(recs[0]).toMatchObject({ 'gen_ai.provider.name': 'eachlabs', settings: { resolution: '1080p', duration: 5, version: '1.0.0' }, user_id: 'u1' });
    expect(recs[1]).toMatchObject({ units: { input_videos: 1, cost_usd: 0.1617, predict_seconds: 41.2 }, user_id: 'u1' });
    expect(JSON.stringify(recs)).not.toContain('kid');
    expect(JSON.stringify(recs)).not.toContain('cdn.example.com');
  });

  it('finishes a failed prediction with its message and a cancelled one without, and records a refused create', async () => {
    statuses = [{ status: 'failed', error: 'Out of memory   on the GPU', metrics: { cost: 0 } }];
    const a = await flow();
    statuses = [{ status: 'cancelled' }];
    const b = await flow();
    submit = { status: 401, json: { message: 'Invalid API key' } };
    await fetch('https://api.eachlabs.ai/v1/prediction', { method: 'POST', body: JSON.stringify({ model: 'p-video-upscale', input }) });
    const recs = await records();
    expect(recs.map(row)).toEqual([
      ['start', 'p-video-upscale', a, null, null, null],
      ['finish', 'p-video-upscale', a, 'error', 'error', 'Out of memory on the GPU'],
      ['start', 'p-video-upscale', b, null, null, null],
      ['finish', 'p-video-upscale', b, 'error', 'cancelled', null],
      ['call', 'p-video-upscale', null, 'error', 'http_401', 'Invalid API key'],
    ]);
  });
});

describe('Pruna', () => {
  const INPUT = { prompt: 'a photo of my kid', image: 'https://cdn.example.com/in.png', duration: 5, resolution: '720p' };
  const headers = { apikey: 'k', Model: 'p-video', 'Content-Type': 'application/json' };
  async function flow() {
    const submitted = await (await fetch('https://api.pruna.ai/v1/predictions', { method: 'POST', headers, body: JSON.stringify({ input: INPUT }) })).json();
    while (['starting', 'processing'].includes((await (await fetch(submitted.get_url, { headers: { apikey: 'k' } })).json()).status));
    return submitted.id as string;
  }

  it('records a submit and its poll as a start and a finish, failed and canceled ones with a code', async () => {
    statuses = [{ status: 'starting' }, { status: 'processing' }, { status: 'succeeded', generation_url: 'https://api.pruna.ai/v1/predictions/delivery/x.mp4' }];
    const a = await tracker.context({ userId: 'u2' }, flow);
    statuses = [{ status: 'failed', message: 'Prediction failed', error: 'Number of samples, -5, must be non-negative.' }];
    const b = await flow();
    statuses = [{ status: 'canceled', message: 'Prediction was canceled' }];
    const c = await flow();
    const recs = await records();
    expect(recs.map(row)).toEqual([
      ['start', 'p-video', a, null, null, null],
      ['finish', 'p-video', a, 'ok', null, null],
      ['start', 'p-video', b, null, null, null],
      ['finish', 'p-video', b, 'error', 'failed', 'Number of samples, -5, must be non-negative.'],
      ['start', 'p-video', c, null, null, null],
      ['finish', 'p-video', c, 'error', 'cancelled', null],
    ]);
    expect(recs[0]).toMatchObject({ 'gen_ai.provider.name': 'pruna', settings: { duration: 5, resolution: '720p' }, user_id: 'u2' });
    expect(recs[1]).toMatchObject({ units: { input_images: 1 }, user_id: 'u2' });
    expect(JSON.stringify(recs)).not.toContain('kid');
  });

  it('records Try-Sync as one call without an id, and refused submits with their code, request id and message', async () => {
    await fetch('https://api.pruna.ai/v1/predictions', { method: 'POST', headers: { ...headers, 'Try-Sync': 'true' }, body: JSON.stringify({ input: INPUT }) });
    submit = { status: 400, json: { error: { code: 'VALIDATION_ERROR', message: 'The prompt was refused.', details: '...' }, request_id: 'req_1234567890' } };
    await fetch('https://api.pruna.ai/v1/predictions', { method: 'POST', headers, body: JSON.stringify({ input: INPUT }) });
    submit = { status: 422, json: { detail: '- input.prompt: Field required\n', status: 422, title: 'Input validation failed' } };
    await fetch('https://api.pruna.ai/v1/predictions', { method: 'POST', headers, body: JSON.stringify({ input: {} }) });
    await settle(); // the refusals' bodies are read beside the app: the next one fails at once
    net.route((r) => (r.host === 'api.pruna.ai' && r.headers.model === 'hangs' ? { hangUp: true } : undefined));
    await expect(fetch('https://api.pruna.ai/v1/predictions', { method: 'POST', headers: { ...headers, Model: 'hangs' }, body: '{}' })).rejects.toThrow();
    const recs = await records();
    expect(recs.slice(0, 3).map(row)).toEqual([
      ['call', 'p-video', null, 'ok', null, null],
      ['call', 'p-video', 'req_1234567890', 'error', 'VALIDATION_ERROR', 'The prompt was refused.'],
      ['call', 'p-video', null, 'error', 'http_422', '- input.prompt: Field required'],
    ]);
    expect(recs[0]).toMatchObject({ settings: { duration: 5, resolution: '720p' } });
    expect(recs[3]).toMatchObject({ phase: 'call', 'gen_ai.request.model': 'hangs', status: 'error' });
  });
});
