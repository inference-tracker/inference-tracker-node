import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateText, streamText, embed } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAzure } from '@ai-sdk/azure';
import { createVertex } from '@ai-sdk/google-vertex';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';
import { converseEvents } from './eventstream.js';
import { fakeServiceAccount, googleRoutes } from './google.js';

const net = new FakeNetwork();
const catcher = new Catcher();

const responsesAnswer = (model: string) => ({
  id: 'resp_ai1',
  object: 'response',
  created_at: 1,
  status: 'completed',
  model,
  output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'a secret', annotations: [] }] }],
  usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 150 },
});

beforeAll(async () => {
  process.env.GOOGLE_APPLICATION_CREDENTIALS = fakeServiceAccount();
  await net.start();
  await catcher.start();
  googleRoutes(net);
  net.route((r) => {
    if ((r.host === 'api.openai.com' || r.host.endsWith('.openai.azure.com')) && r.path.split('?')[0].endsWith('/responses')) return { json: responsesAnswer(r.json().model), headers: { 'x-request-id': 'xr-1' } };
    if (r.host === 'api.openai.com' && r.path === '/v1/embeddings') return { json: { object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], model: 'text-embedding-3-small', usage: { prompt_tokens: 7, total_tokens: 7 } } };
    if (r.host === 'api.anthropic.com' && r.path === '/v1/messages') {
      return { json: { id: 'msg_ai', type: 'message', role: 'assistant', model: r.json().model, content: [{ type: 'text', text: 'secret' }], stop_reason: 'end_turn', usage: { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 6 } } };
    }
    const m = /^\/model\/([^/]+)\/(converse|converse-stream)$/.exec(r.path);
    if (r.host.startsWith('bedrock-runtime.') && m) {
      const usage = { inputTokens: 40, outputTokens: 8, totalTokens: 48, cacheReadInputTokens: 300, cacheWriteInputTokens: 20 };
      if (m[2] === 'converse') return { json: { output: { message: { role: 'assistant', content: [{ text: 'secret' }] } }, stopReason: 'end_turn', usage, metrics: { latencyMs: 300 } }, headers: { 'x-amzn-requestid': 'conv-1' } };
      return {
        raw: converseEvents([
          ['messageStart', { role: 'assistant' }],
          ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'secret' } }],
          ['contentBlockStop', { contentBlockIndex: 0 }],
          ['messageStop', { stopReason: 'end_turn' }],
          ['metadata', { usage, metrics: { latencyMs: 200 } }],
        ]),
        headers: { 'content-type': 'application/vnd.amazon.eventstream', 'x-amzn-requestid': 'conv-2' },
      };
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

describe('the Vercel AI SDK', () => {
  it('records @ai-sdk/openai (the Responses API)', async () => {
    const openai = createOpenAI({ apiKey: 'sk-fake' });
    await tracker.context({ userId: 'u8' }, () => generateText({ model: openai('gpt-5.5-mini'), prompt: 'secret' }));
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'openai', 'gen_ai.request.model': 'gpt-5.5-mini', 'gen_ai.response.id': 'resp_ai1', user_id: 'u8', units: { input_tokens: 120, cached_input_tokens: 100, output_tokens: 30, reasoning_tokens: 10 } });
    expect(JSON.stringify(rec)).not.toContain('secret');
  });

  it('records embed', async () => {
    const openai = createOpenAI({ apiKey: 'sk-fake' });
    await embed({ model: openai.embedding('text-embedding-3-small'), value: 'secret' });
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.request.model': 'text-embedding-3-small', units: { input_tokens: 7 } });
  });

  it('records @ai-sdk/azure with the resource', async () => {
    const azure = createAzure({ resourceName: 'acme-east', apiKey: 'k' });
    await generateText({ model: azure('gpt-5.5'), prompt: 'secret' });
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'azure.ai.openai', 'gen_ai.request.model': 'gpt-5.5', units: { input_tokens: 120 } });
    expect(rec.settings).toMatchObject({ azure_resource: 'acme-east' });
  });

  it('records @ai-sdk/google-vertex', async () => {
    const vertex = createVertex({ project: 'acme-proj', location: 'global' });
    await generateText({ model: vertex('gemini-3.8-flash'), prompt: 'secret' });
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'gcp.vertex_ai', 'gen_ai.request.model': 'gemini-3.8-flash', units: { input_tokens: 1300, output_tokens: 40 } });
  });

  it('records @ai-sdk/anthropic', async () => {
    const anthropic = createAnthropic({ apiKey: 'sk-ant-fake' });
    await generateText({ model: anthropic('claude-haiku-5-5'), prompt: 'secret' });
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'anthropic', 'gen_ai.response.id': 'msg_ai', units: { input_tokens: 5, output_tokens: 6 } });
  });

  it('records @ai-sdk/amazon-bedrock (Converse), whole and streamed', async () => {
    const bedrock = createAmazonBedrock({ region: 'eu-central-1', accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake' });
    await tracker.context({ taskId: 't-ai' }, () => generateText({ model: bedrock('eu.anthropic.claude-sonnet-4-6'), prompt: 'secret' }));
    const result = streamText({ model: bedrock('eu.anthropic.claude-sonnet-4-6'), prompt: 'secret' });
    expect(await result.text).toBe('secret');
    const recs = await records();
    expect(recs).toHaveLength(2);
    const whole = recs.find((r) => r['gen_ai.response.id'] === 'conv-1');
    const streamed = recs.find((r) => r['gen_ai.response.id'] === 'conv-2');
    const units = { input_tokens: 360, cached_input_tokens: 300, cache_write_input_tokens: 20, output_tokens: 8 };
    expect(whole).toMatchObject({ 'gen_ai.provider.name': 'aws.bedrock', 'gen_ai.request.model': 'eu.anthropic.claude-sonnet-4-6', task_id: 't-ai', settings: { aws_region: 'eu-central-1' }, units });
    expect(streamed).toMatchObject({ units });
  });
});
