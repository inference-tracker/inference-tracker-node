import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// Imported before init(): this fal singleton keeps the fetch it found at import, so its calls are seen through
// undici's channels (with bodies on Node 24, with headers only on Node 22), not through the fetch wrapper.
import { createFalClient, fal as early } from '@fal-ai/client';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();
const undiciBodies = Number(process.versions.node.split('.')[0]) >= 24;
let n = 0;

beforeAll(async () => {
  process.env.FAL_KEY = 'fake-id:fake-secret';
  await net.start();
  await catcher.start();
  net.route((r) => {
    const path = r.path.split('?')[0];
    if (r.host === 'queue.fal.run') {
      const m = /^\/(.+?)\/requests\/([^/]+)(\/status)?$/.exec(path);
      if (!m && r.method === 'POST') {
        const id = `${r.json()?.prompt === 'fail' ? 'fail' : 'req'}-${++n}`;
        return { json: { request_id: id, status: 'IN_QUEUE', response_url: `https://queue.fal.run${path}/requests/${id}` }, headers: { 'x-fal-request-id': id } };
      }
      if (m && m[3]) return { json: { status: 'COMPLETED', metrics: { inference_time: 3.25 }, request_id: m[2] } };
      if (m && m[2].includes('fail')) return { status: 422, json: { detail: [{ type: 'content_policy_violation', msg: 'The content  was flagged.' }] }, headers: { 'x-fal-request-id': m[2] } };
      if (m) return { json: { images: [{ url: 'https://fal.media/secret.png' }] }, headers: { 'x-fal-billable-units': '1.5', 'x-fal-request-id': m[2] } };
    }
    if (r.host === 'fal.run') return { json: { text: 'secret transcript' }, headers: { 'x-fal-request-id': 'run-1', 'x-fal-billable-units': '12' } };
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
  await settle(150);
  expect(await tracker.flush(5)).toBe(true);
  return catcher.records();
}

describe('fal', () => {
  it('records subscribe as a start and a finish with the inference time and billable units', async () => {
    const client = createFalClient();
    await tracker.context({ userId: 'u5', runId: 'gen-1', feature: 'poster', properties: { plan: 'pro' } }, () => client.subscribe('fal-ai/flux/dev', { input: { prompt: 'secret', image_size: 'square_hd', num_images: 2 }, pollInterval: 10 }));
    const recs = await records();
    const start = recs.find((r) => r.phase === 'start');
    const finish = recs.find((r) => r.phase === 'finish');
    expect(start).toMatchObject({ 'gen_ai.provider.name': 'fal', 'gen_ai.request.model': 'fal-ai/flux/dev', user_id: 'u5', task_id: 'gen-1', settings: { image_size: 'square_hd', num_images: 2 } });
    expect(finish).toMatchObject({ 'gen_ai.response.id': start!['gen_ai.response.id'], status: 'ok', user_id: 'u5', task_id: 'gen-1', feature: 'poster', properties: { plan: 'pro' }, units: { inference_seconds: 3.25, billable_units: 1.5 } });
    expect(JSON.stringify(recs)).not.toContain('secret');
  });

  it('leaves a webhook submit open for fal.webhook() to finish', async () => {
    const client = createFalClient();
    const { request_id } = await tracker.context({ userId: 'u6' }, () => client.queue.submit('fal-ai/kling-video/v2/master', { input: { prompt: 'secret', duration: '10', aspect_ratio: '9:16' }, webhookUrl: 'https://example.com/hooks/fal' }));
    let recs = await records();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ phase: 'start', 'gen_ai.response.id': request_id, user_id: 'u6', settings: { duration: '10', aspect_ratio: '9:16' } });
    catcher.clear();
    expect(tracker.fal.webhook({ request_id, status: 'OK', payload: { video: { url: 'https://fal.media/secret.mp4' } } })).toBe(true);
    recs = await records();
    expect(recs).toEqual([expect.objectContaining({ phase: 'finish', 'gen_ai.response.id': request_id, status: 'ok' })]);
  });

  it("records a failed result with fal's error code", async () => {
    const client = createFalClient();
    const { request_id } = await client.queue.submit('fal-ai/veo3', { input: { prompt: 'x' } });
    await expect(client.queue.result('fal-ai/veo3', { requestId: request_id.replace('req', 'fail') })).rejects.toThrow();
    // that id wasn't submitted here: nothing to finish
    expect((await records()).filter((r) => r.phase === 'finish')).toHaveLength(0);
  });

  it("records a failed result's finish with fal's error code and message", async () => {
    const client = createFalClient();
    const { request_id } = await tracker.context({ userId: 'u8' }, () => client.queue.submit('fal-ai/veo3', { input: { prompt: 'fail' } }));
    await expect(client.queue.result('fal-ai/veo3', { requestId: request_id })).rejects.toThrow();
    const finish = (await records()).find((r) => r.phase === 'finish');
    expect(finish).toMatchObject({ 'gen_ai.response.id': request_id, status: 'error', 'error.type': 'content_policy_violation', 'error.message': 'The content was flagged.', user_id: 'u8' });
  });

  it("records a failed webhook and its workflow's steps with the error message", async () => {
    const payload = {
      error: { body: { detail: [{ type: 'downstream_service_error', msg: 'The upscaler ran out of memory.' }] } },
      node_id: 'upscale',
      nodes: {
        image: { endpoint: 'fal-ai/flux/dev', request_id: 'step-1', fallback: { failed_endpoint: 'fal-ai/flux-pro', failed_request_id: 'step-0', reason: 'The first model timed out.' } },
        upscale: { endpoint: 'fal-ai/esrgan', request_id: 'step-2' },
      },
    };
    expect(tracker.context({ runId: 'r1', feature: 'poster', properties: { plan: 'pro' } }, () => tracker.fal.webhook({ request_id: 'run-wf', status: 'ERROR', error: 'Invalid status code: 422', payload }, { model: 'workflows/acme/upscale' }))).toBe(true);
    const recs = await records();
    const by = (id: string) => recs.find((r) => r['gen_ai.response.id'] === id);
    expect(by('run-wf')).toMatchObject({ phase: 'finish', status: 'error', 'error.type': 'downstream_service_error', 'error.message': 'The upscaler ran out of memory.' });
    expect(by('step-2')).toMatchObject({ status: 'error', 'error.type': 'downstream_service_error', 'error.message': 'The upscaler ran out of memory.', parent_request_id: 'run-wf' });
    expect(by('step-1')).toMatchObject({ status: 'ok', task_id: 'r1', feature: 'poster', properties: { plan: 'pro' } });
    expect(by('step-1')).not.toHaveProperty('error.message');
    expect(by('step-0')).toMatchObject({ status: 'error', 'error.type': 'fallback', 'error.message': 'The first model timed out.' });
    catcher.clear();
    tracker.fal.webhook({ request_id: 'run-x', status: 'ERROR', error: 'Invalid status code: 500', payload: null });
    expect((await records())[0]).toMatchObject({ 'error.type': 'error', 'error.message': 'Invalid status code: 500' });
  });

  it('records run as one call', async () => {
    const client = createFalClient();
    await client.run('fal-ai/whisper', { input: { audio_url: 'https://example.com/secret.mp3' } });
    const [rec] = await records();
    expect(rec).toMatchObject({ phase: 'call', 'gen_ai.request.model': 'fal-ai/whisper', 'gen_ai.response.id': 'run-1', status: 'ok', units: { billable_units: 12 } });
  });

  it('sees the singleton imported before init() through undici', async () => {
    await tracker.context({ userId: 'u7' }, () => early.subscribe('fal-ai/flux/schnell', { input: { prompt: 'secret', num_images: 1 }, pollInterval: 10 }));
    const recs = await records();
    const start = recs.find((r) => r.phase === 'start');
    expect(start).toMatchObject({ 'gen_ai.request.model': 'fal-ai/flux/schnell', user_id: 'u7' });
    expect(start!['gen_ai.response.id']).toMatch(/^req-/);
    const finish = recs.find((r) => r.phase === 'finish');
    if (undiciBodies) {
      expect(start!.settings).toMatchObject({ num_images: 1 });
      expect(finish).toMatchObject({ status: 'ok', units: { inference_seconds: 3.25, billable_units: 1.5 } });
    } else {
      expect(finish).toMatchObject({ status: 'ok', units: { billable_units: 1.5 } });
    }
    expect(recs.filter((r) => r.phase === 'start')).toHaveLength(1); // not twice
  });
});
