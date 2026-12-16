import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';
import { AnthropicFoundry } from '@anthropic-ai/foundry-sdk';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';
import { bedrockChunks, frame } from './eventstream.js';

const net = new FakeNetwork();
const catcher = new Catcher();
const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-XYZW';

const message = (model: string, id = 'msg_01') => ({
  id,
  type: 'message',
  role: 'assistant',
  model,
  content: [{ type: 'text', text: 'a secret answer' }],
  stop_reason: 'end_turn',
  usage: {
    input_tokens: 10,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 200,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200 },
    output_tokens: 50,
    service_tier: 'standard',
  },
});

const streamEvents = (model: string) => [
  { type: 'message_start', message: { ...message(model, 'msg_s'), content: [], usage: { input_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'secret words' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } },
  { type: 'message_stop' },
];

beforeAll(async () => {
  process.env.AWS_ACCESS_KEY_ID = 'AKIAFAKEFAKEFAKE';
  process.env.AWS_SECRET_ACCESS_KEY = 'fake';
  await net.start();
  await catcher.start();
  net.route((r) => {
    if (r.host === 'api.anthropic.com' && r.path === '/v1/messages') {
      const body = r.json();
      if (body.stream && body.model === 'overloaded') return { sse: [streamEvents('claude-opus-5-5')[0], { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }] };
      if (body.stream) return { sse: streamEvents(body.model) };
      return { json: message(body.model), headers: { 'request-id': 'req_011' } };
    }
    const bedrock = /^\/model\/([^/]+)\/(invoke|invoke-with-response-stream)$/.exec(r.path);
    if (r.host.startsWith('bedrock-runtime.') && bedrock) {
      const model = decodeURIComponent(bedrock[1]);
      if (model.includes('throttled')) return { status: 429, json: { message: 'slow down' }, headers: { 'x-amzn-errortype': 'ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/', 'x-amzn-requestid': 'aws-req-t' } };
      if (model.includes('cut-off')) {
        const raw = Buffer.concat([bedrockChunks(streamEvents(model).slice(0, 1)), frame({ ':message-type': 'exception', ':exception-type': 'modelStreamErrorException', ':content-type': 'application/json' }, { message: 'The model stopped  early.' })]);
        return { raw, headers: { 'content-type': 'application/vnd.amazon.eventstream', 'x-amzn-requestid': 'aws-req-x' } };
      }
      if (bedrock[2] === 'invoke') return { json: message(model, 'msg_bdrk_01'), headers: { 'x-amzn-requestid': 'aws-req-1' } };
      return { raw: bedrockChunks(streamEvents(model)), headers: { 'content-type': 'application/vnd.amazon.eventstream', 'x-amzn-requestid': 'aws-req-2' } };
    }
    if (r.host.endsWith('.services.ai.azure.com') && r.path === '/anthropic/v1/messages') return { json: message(r.json().model, 'msg_f'), headers: { 'apim-request-id': 'apim-1' } };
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
  await settle();
  expect(await tracker.flush(5)).toBe(true);
  return catcher.records();
}

describe("Anthropic's API", () => {
  it('records a message with all of the input counted, the cache apart, and the key hint', async () => {
    const client = new Anthropic({ apiKey: KEY });
    await tracker.context({ userId: 'u2' }, () => client.messages.create({ model: 'claude-sonnet-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'secret prompt' }], thinking: { type: 'enabled', budget_tokens: 2000 } } as any));
    const [rec] = await records();
    expect(rec).toMatchObject({
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-sonnet-5-5',
      'gen_ai.response.id': 'msg_01',
      user_id: 'u2',
      units: { input_tokens: 1210, cached_input_tokens: 1000, cache_write_input_tokens: 200, cache_write_1h_input_tokens: 200, output_tokens: 50 },
      settings: { key_hint: 'sk-ant-a…XYZW', service_tier: 'standard', thinking_budget: 2000 },
    });
    expect(JSON.stringify(rec)).not.toContain('secret');
  });

  it('records a stream with the final output count', async () => {
    const client = new Anthropic({ apiKey: KEY });
    const stream = client.messages.stream({ model: 'claude-haiku-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'x' }] });
    const final = await stream.finalMessage();
    expect(final.usage.output_tokens).toBe(42);
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.response.id': 'msg_s', units: { input_tokens: 510, cached_input_tokens: 500, output_tokens: 42 } });
  });
});

describe('Bedrock', () => {
  it('records invoke with the inference profile from the address, the region and the AWS request id', async () => {
    const client = new AnthropicBedrock({ awsRegion: 'eu-central-1', awsAccessKey: 'AKIAFAKE', awsSecretKey: 'fake' });
    await tracker.context({ taskId: 'thread-1' }, () => client.messages.create({ model: 'eu.anthropic.claude-sonnet-4-6', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] }));
    const [rec] = await records();
    expect(rec).toMatchObject({
      'gen_ai.provider.name': 'aws.bedrock',
      'gen_ai.request.model': 'eu.anthropic.claude-sonnet-4-6',
      'gen_ai.response.id': 'aws-req-1',
      task_id: 'thread-1',
      settings: { aws_region: 'eu-central-1' },
      units: { input_tokens: 1210, output_tokens: 50 },
    });
  });

  it('records a streamed invoke from its event stream', async () => {
    const client = new AnthropicBedrock({ awsRegion: 'us-east-1', awsAccessKey: 'AKIAFAKE', awsSecretKey: 'fake' });
    const stream = client.messages.stream({ model: 'us.anthropic.claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
    const final = await stream.finalMessage();
    expect(final.content[0]).toMatchObject({ text: 'secret words' });
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.request.model': 'us.anthropic.claude-opus-5-5', 'gen_ai.response.id': 'aws-req-2', units: { input_tokens: 510, output_tokens: 42 } });
  });

  it("records a throttled call with Bedrock's error code", async () => {
    const client = new AnthropicBedrock({ awsRegion: 'eu-west-1', awsAccessKey: 'AKIAFAKE', awsSecretKey: 'fake', maxRetries: 0 });
    await expect(client.messages.create({ model: 'eu.anthropic.throttled', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow();
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'error', 'error.type': 'ThrottlingException', 'error.message': 'slow down', 'gen_ai.response.id': 'aws-req-t' });
  });

  it("records a stream Bedrock cut off with the exception's code and message", async () => {
    const client = new AnthropicBedrock({ awsRegion: 'eu-west-1', awsAccessKey: 'AKIAFAKE', awsSecretKey: 'fake', maxRetries: 0 });
    const stream = client.messages.stream({ model: 'eu.anthropic.cut-off', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
    await stream.finalMessage().catch(() => undefined);
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'error', 'error.type': 'modelStreamErrorException', 'error.message': 'The model stopped early.', 'gen_ai.response.id': 'aws-req-x' });
  });
});

describe("Anthropic's API, a stream that fails", () => {
  it("records the error event's type and message", async () => {
    const client = new Anthropic({ apiKey: KEY, maxRetries: 0 });
    const stream = client.messages.stream({ model: 'overloaded', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
    await stream.finalMessage().catch(() => undefined);
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'error', 'error.type': 'overloaded_error', 'error.message': 'Overloaded', 'gen_ai.response.id': 'msg_s' });
  });
});

describe('Azure AI Foundry', () => {
  it('records Claude on Foundry with the resource', async () => {
    const client = new AnthropicFoundry({ resource: 'acme-foundry', apiKey: 'k' });
    await client.messages.create({ model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.provider.name': 'azure.ai.openai', 'gen_ai.response.id': 'msg_f', settings: { azure_resource: 'acme-foundry' }, units: { output_tokens: 50 } });
  });
});
