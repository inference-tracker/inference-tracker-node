import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicBedrock, AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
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

describe("Anthropic's API through a cloud", () => {
  it('Bedrock has its own Anthropic route, AWS and Google Cloud pass on to Anthropic', async () => {
    net.route((r) => (/\/v1\/messages$/.test(r.path) && /api\.aws$|^claude\.googleapis\.com$/.test(r.host) ? { json: message(r.json().model, 'msg_c'), headers: { 'x-amzn-requestid': 'aws-req-m' } } : undefined));
    await new AnthropicBedrockMantle({ awsRegion: 'us-east-1', apiKey: 'bedrock-key' }).messages.create({ model: 'anthropic.claude-opus-5-6', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
    const body = JSON.stringify({ model: 'claude-opus-5-6' });
    await fetch('https://aws-external-anthropic.eu-west-1.api.aws/v1/messages', { method: 'POST', body });
    await fetch('https://claude.googleapis.com/v1/projects/acme-prod/locations/global/v1/messages', { method: 'POST', body });
    expect((await records()).map((r) => [r['gen_ai.provider.name'], r['gen_ai.response.id'], r.settings.aws_region ?? r.settings.gcp_project])).toEqual([
      ['aws.bedrock', 'aws-req-m', 'us-east-1'],
      ['anthropic', 'msg_c', 'eu-west-1'],
      ['anthropic', 'msg_c', 'acme-prod'],
    ]);
  });
});

describe('what the answer bills apart', () => {
  it("adds a compaction's tokens, and records an advisor's model as a call of its own", async () => {
    const step = { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const iterations = [{ type: 'compaction', ...step }, { type: 'message', ...step }, { type: 'advisor_message', model: 'claude-fable-5-1', ...step }];
    net.route((r) => (r.host === 'api.anthropic.com' && r.body.includes('iterate') ? { json: { ...message('claude-opus-5-6'), usage: { input_tokens: 100, output_tokens: 20, iterations } } } : undefined));
    await tracker.context({ runId: 'r1' }, () => new Anthropic({ apiKey: KEY }).messages.create({ model: 'claude-opus-5-6', max_tokens: 10, messages: [{ role: 'user', content: 'iterate' }] }));
    const [call, advisor] = await records();
    expect(call.units).toEqual({ input_tokens: 110, output_tokens: 24 });
    expect(advisor).toMatchObject({ 'gen_ai.request.model': 'claude-fable-5-1', units: { input_tokens: 10, output_tokens: 4 }, parent_provider: 'anthropic', parent_request_id: 'msg_01', task_id: 'r1' });
    expect(advisor['gen_ai.response.id']).toBeUndefined();
  });
});

describe('batches', () => {
  it('are recorded when their results are read, for who made them, once', async () => {
    const batch = (ended: boolean) => ({
      id: 'msgbatch_1', type: 'message_batch', processing_status: ended ? 'ended' : 'in_progress', created_at: '2026-12-01T10:00:00Z', ended_at: ended ? '2026-12-01T10:30:00Z' : null,
      results_url: ended ? 'https://api.anthropic.com/v1/messages/batches/msgbatch_1/results' : null, request_counts: {},
    });
    const lines = [
      { custom_id: 'a', result: { type: 'succeeded', message: message('claude-opus-5-6', 'msg_a') } },
      { custom_id: 'b', result: { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: 'Too long' } } } },
      { custom_id: 'c', result: { type: 'expired' } },
      { custom_id: 'd', result: { type: 'canceled' } },
    ];
    net.route((r) => {
      if (r.path === '/v1/messages/batches') return { json: batch(false) };
      if (r.path === '/v1/messages/batches/msgbatch_1') return { json: batch(true) };
      if (r.path === '/v1/messages/batches/msgbatch_1/results') return { raw: Buffer.from(lines.map((l) => JSON.stringify(l) + '\n').join('')), headers: { 'content-type': 'application/x-jsonl' } };
      return undefined;
    });
    const client = new Anthropic({ apiKey: KEY });
    await tracker.context({ userId: 'u1', feature: 'tag-photos' }, () => client.messages.batches.create({ requests: [{ custom_id: 'a', params: { model: 'claude-opus-5-6', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] } }] }));
    const read = async () => {
      const seen: string[] = [];
      for await (const line of await client.messages.batches.results('msgbatch_1')) seen.push(line.custom_id);
      return seen;
    };
    expect(await read()).toEqual(['a', 'b', 'c', 'd']);
    const first = await records();
    expect(first.map((r) => [r['gen_ai.response.id'], r.status, r['error.type']])).toEqual([['msg_a', 'ok', undefined], [undefined, 'error', 'invalid_request_error'], [undefined, 'error', 'expired'], [undefined, 'cancelled', 'canceled']]);
    expect(first[0]).toMatchObject({ user_id: 'u1', feature: 'tag-photos', started_at: 1796119200, duration_s: 1800, settings: { service_tier: 'batch', key_hint: 'sk-ant-a…XYZW' }, units: { input_tokens: 1210, output_tokens: 50 } });
    // The Python library gives the same id: sha256("anthropic-batch|msgbatch_1|a").
    expect(first[0].id).toBe('6397dce8c89a31d5f431256059541e13');
    catcher.clear();
    await read();
    expect((await records()).map((r) => r.id)).toEqual(first.map((r) => r.id));
  });
});
