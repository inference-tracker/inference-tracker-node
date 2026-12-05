import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();

const usage = {
  promptTokenCount: 1300,
  candidatesTokenCount: 40,
  thoughtsTokenCount: 200,
  promptTokensDetails: [
    { modality: 'TEXT', tokenCount: 100 },
    { modality: 'IMAGE', tokenCount: 1200 },
  ],
  candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 40 }],
  trafficType: 'ON_DEMAND',
};

export function fakeServiceAccount(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const dir = mkdtempSync(path.join(tmpdir(), 'it-sa-'));
  const file = path.join(dir, 'sa.json');
  writeFileSync(file, JSON.stringify({ type: 'service_account', project_id: 'acme-proj', private_key_id: 'k1', private_key: privateKey, client_email: 'sa@acme-proj.iam.gserviceaccount.com', client_id: '1', token_uri: 'https://oauth2.googleapis.com/token' }));
  return file;
}

export function googleRoutes(n: FakeNetwork): void {
  n.route((r) => {
    if (r.host === 'oauth2.googleapis.com' && r.path === '/token') return { json: { access_token: 'fake-token', expires_in: 3600, token_type: 'Bearer' } };
    if (r.host.endsWith('aiplatform.googleapis.com')) {
      if (r.path.endsWith(':generateContent')) return { json: { candidates: [{ content: { role: 'model', parts: [{ text: '{"a":"secret"}' }] }, finishReason: 'STOP' }], usageMetadata: usage, modelVersion: 'gemini-3.8-flash', responseId: 'resp-g1' } };
      if (r.path.endsWith(':predictLongRunning')) return { json: { name: `${r.path.slice(r.path.indexOf('projects/'), r.path.indexOf(':'))}/operations/op-1` } };
      if (r.path.endsWith(':fetchPredictOperation')) {
        return { json: { name: r.json().operationName, done: true, response: { '@type': 'type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse', raiMediaFilteredCount: 0, videos: [{ bytesBase64Encoded: 'A'.repeat(300000), mimeType: 'video/mp4' }] } } };
      }
    }
    if (r.host === 'generativelanguage.googleapis.com' && r.path.includes(':streamGenerateContent')) {
      return {
        sse: [
          { candidates: [{ content: { parts: [{ text: 'sec' }] } }], usageMetadata: { promptTokenCount: 9 }, modelVersion: 'gemini-3.8-flash', responseId: 'resp-s' },
          { candidates: [{ content: { parts: [{ text: 'ret' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, totalTokenCount: 12 }, modelVersion: 'gemini-3.8-flash', responseId: 'resp-s' },
        ],
      };
    }
    return undefined;
  });
}

beforeAll(async () => {
  process.env.GOOGLE_APPLICATION_CREDENTIALS = fakeServiceAccount();
  await net.start();
  await catcher.start();
  googleRoutes(net);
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

describe('Vertex AI through @google/genai', () => {
  it('records generateContent with tokens by kind, thinking and the project', async () => {
    const ai = new GoogleGenAI({ vertexai: true, project: 'acme-proj', location: 'global' });
    await tracker.context({ userId: 'u3' }, () =>
      ai.models.generateContent({ model: 'gemini-3.8-flash', contents: [{ role: 'user', parts: [{ inlineData: { data: 'B'.repeat(400000), mimeType: 'image/png' } }, { text: 'secret prompt' }] }], config: { thinkingConfig: { thinkingBudget: 512 } } }),
    );
    const recs = await records();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      'gen_ai.provider.name': 'gcp.vertex_ai',
      'gen_ai.request.model': 'gemini-3.8-flash',
      'gen_ai.response.id': 'resp-g1',
      user_id: 'u3',
      units: { input_tokens: 1300, output_tokens: 40, thinking_tokens: 200, input_text_tokens: 100, input_image_tokens: 1200, output_text_tokens: 40 },
      settings: { gcp_project: 'acme-proj', thinking_budget: 512, traffic_type: 'ON_DEMAND' },
    });
  });

  it('records Veo as a start and a finish with the seconds of video', async () => {
    const ai = new GoogleGenAI({ vertexai: true, project: 'acme-proj', location: 'us-central1' });
    let op = await tracker.context({ userId: 'u4', taskId: 'job-9' }, () =>
      ai.models.generateVideos({ model: 'veo-3.1-generate', prompt: 'secret', config: { numberOfVideos: 1, resolution: '720p', durationSeconds: '8' as any, aspectRatio: '9:16', generateAudio: true } }),
    );
    op = await ai.operations.getVideosOperation({ operation: op });
    expect(op.done).toBe(true);
    const recs = await records();
    const start = recs.find((r) => r.phase === 'start');
    const finish = recs.find((r) => r.phase === 'finish');
    expect(start).toMatchObject({ 'gen_ai.request.model': 'veo-3.1-generate', user_id: 'u4', task_id: 'job-9', settings: { duration_seconds: '8', resolution: '720p', generate_audio: true, number_of_videos: 1, aspect_ratio: '9:16', gcp_project: 'acme-proj' } });
    expect(finish).toMatchObject({ 'gen_ai.response.id': start['gen_ai.response.id'], status: 'ok', user_id: 'u4', units: { videos: 1, video_seconds: 8 } });
    expect(start['gen_ai.response.id']).toMatch(/operations\/op-1$/);
  });
});

describe('the Gemini API', () => {
  it('records a stream from its last usage', async () => {
    const ai = new GoogleGenAI({ apiKey: 'fake-gemini-key' });
    let text = '';
    for await (const chunk of await ai.models.generateContentStream({ model: 'gemini-3.8-flash', contents: 'x' })) text += chunk.text ?? '';
    expect(text).toBe('secret');
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'gcp.gemini', 'gen_ai.response.id': 'resp-s', units: { input_tokens: 9, output_tokens: 3 } });
  });
});
