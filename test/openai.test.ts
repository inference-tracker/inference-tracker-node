import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import OpenAI4, { AzureOpenAI as AzureOpenAI4 } from 'openai';
import OpenAI6 from 'openai6';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();
const KEY = 'sk-proj-abcdefgh1234567890abcdefgh1234567890wxyz';

function responsesAnswer(model: string) {
  return {
    id: 'resp_123',
    object: 'response',
    model,
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a secret answer' }] }],
    usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 150 },
  };
}

function chatAnswer(model: string) {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: '{"a":1}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } },
  };
}

beforeAll(async () => {
  await net.start();
  await catcher.start();
  net.route((r) => {
    if (r.path.endsWith('/traces/ingest')) return { status: 204, json: {} };
    if (r.path.endsWith('/responses') && r.method === 'POST' && r.json().model === 'fails-midway') {
      return {
        sse: [
          { type: 'response.created', response: { id: 'resp_f', model: 'gpt-5.5', status: 'in_progress' } },
          { type: 'response.failed', response: { id: 'resp_f', model: 'gpt-5.5', status: 'failed', error: { code: 'server_error', message: 'The model  had an error.' } } },
        ],
      };
    }
    if (r.path.endsWith('/responses') && r.method === 'POST' && r.json().model === 'gateway') return { status: 502, raw: Buffer.from('upstream connect error'), headers: { 'content-type': 'text/plain' } };
    if (r.path.endsWith('/responses') && r.method === 'POST') return { json: responsesAnswer('gpt-5.5-2026-10-01'), headers: { 'x-request-id': 'req_r' } };
    if (r.path.includes('/chat/completions') && r.method === 'POST') {
      const body = r.json();
      if (body.model === 'refused') return { status: 400, json: { error: { code: 'content_filter', message: 'about the prompt' } } };
      if (body.stream) {
        return {
          sse: [
            { id: 'chatcmpl-s', model: 'gpt-5.5', choices: [{ delta: { content: 'he' } }] },
            { id: 'chatcmpl-s', model: 'gpt-5.5', choices: [{ delta: { content: 'llo' } }] },
            { id: 'chatcmpl-s', model: 'gpt-5.5', choices: [], usage: { prompt_tokens: 11, completion_tokens: 2 } },
          ],
        };
      }
      return { json: chatAnswer(body.model ?? 'gpt-5.5') };
    }
    if (r.path.endsWith('/embeddings')) return { json: { data: [{ embedding: [0.1] }], model: 'text-embedding-3-small', usage: { prompt_tokens: 7 } }, headers: { 'x-request-id': 'req_e' } };
    if (r.path.endsWith('/files')) return { json: { id: 'file-1' } };
    return undefined;
  });
  tracker.init(catcher.dsn(), { repo: 'acme/app', environment: 'test', background: false });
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

describe.each([
  ['openai 4 (node-fetch, node:http)', OpenAI4],
  ['openai 6 (fetch)', OpenAI6],
])('%s', (_name, OpenAI: any) => {
  it('records a responses call on Azure with the user, resource and usage', async () => {
    const client = new OpenAI({ baseURL: 'https://acme-res.services.ai.azure.com/openai/v1/', apiKey: 'azure-key' });
    await tracker.context({ userId: 'u1', taskId: 't1' }, async () => {
      const r = await client.responses.create({ model: 'gpt-5.5', input: 'hello secret prompt', reasoning: { effort: 'low' } });
      expect(r.output_text).toBe('a secret answer');
    });
    const [rec] = await records();
    expect(rec).toMatchObject({
      phase: 'call',
      'gen_ai.provider.name': 'azure.ai.openai',
      'gen_ai.request.model': 'gpt-5.5-2026-10-01',
      'gen_ai.response.id': 'resp_123',
      status: 'ok',
      user_id: 'u1',
      task_id: 't1',
      units: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30, reasoning_tokens: 10 },
      settings: { azure_resource: 'acme-res', reasoning_effort: 'low', requested_model: 'gpt-5.5' },
    });
    expect(rec['code.functions']?.[0]).toMatch(/openai\.test/);
    expect(JSON.stringify(rec)).not.toContain('secret');
  });

  it('records chat completions on OpenAI with the key hint, never the key', async () => {
    const client = new OpenAI({ apiKey: KEY });
    await client.chat.completions.create({ model: 'gpt-5.5', messages: [{ role: 'user', content: 'hi' }], service_tier: 'flex' } as any);
    const [rec] = await records();
    expect(rec['gen_ai.provider.name']).toBe('openai');
    expect(rec.settings).toEqual({ key_hint: 'sk-proj-…wxyz', service_tier: 'flex' });
    expect(rec.units).toEqual({ input_tokens: 50, output_tokens: 5, cached_input_tokens: 0, reasoning_tokens: 0 });
    expect(JSON.stringify(rec)).not.toContain(KEY);
  });

  it('records a stream when it ends, with its usage', async () => {
    const client = new OpenAI({ apiKey: KEY });
    const stream = await client.chat.completions.create({ model: 'gpt-5.5', messages: [{ role: 'user', content: 'hi' }], stream: true, stream_options: { include_usage: true } });
    let text = '';
    for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? '';
    expect(text).toBe('hello');
    const [rec] = await records();
    expect(rec).toMatchObject({ 'gen_ai.response.id': 'chatcmpl-s', units: { input_tokens: 11, output_tokens: 2 }, status: 'ok' });
  });

  it('records a refused call with the provider code and its message', async () => {
    const client = new OpenAI({ apiKey: KEY, maxRetries: 0 });
    await expect(client.chat.completions.create({ model: 'refused', messages: [] })).rejects.toThrow();
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'error', 'error.type': 'content_filter', 'error.message': 'about the prompt', 'gen_ai.request.model': 'refused' });
  });

  it("leaves the Agents SDK's trace uploads alone", async () => {
    const client = new OpenAI({ apiKey: KEY });
    await client.post('/traces/ingest', { body: { data: [{ object: 'trace', id: 'trace_1' }] } }).catch(() => undefined);
    expect(net.seen.some((r) => r.path === '/v1/traces/ingest')).toBe(true);
    expect(await records()).toHaveLength(0);
  });

  it('records embeddings with the x-request-id, and leaves files alone', async () => {
    const client = new OpenAI({ apiKey: KEY });
    await client.embeddings.create({ model: 'text-embedding-3-small', input: 'x' });
    await client.files.create({ file: new File(['x'], 'a.jsonl'), purpose: 'batch' }).catch(() => undefined);
    const recs = await records();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ 'gen_ai.response.id': 'req_e', units: { input_tokens: 7 } });
  });
});

describe('Azure OpenAI with deployments in the address', () => {
  it('takes the deployment as the model asked for', async () => {
    const client = new AzureOpenAI4({ endpoint: 'https://acme.openai.azure.com', apiKey: 'k', apiVersion: '2025-04-01-preview', deployment: 'my-deploy' });
    await client.chat.completions.create({ model: 'ignored', messages: [{ role: 'user', content: 'x' }] });
    const [rec] = await records();
    expect(rec['gen_ai.provider.name']).toBe('azure.ai.openai');
    expect(rec.settings.azure_resource).toBe('acme');
    expect(rec['gen_ai.request.model']).toBe('ignored');
  });
});

describe('a request that gets no answer', () => {
  it('is one record with the error code and its message', async () => {
    net.route((r) => (r.path.includes('/hang/') ? { hangUp: true } : undefined));
    const client = new OpenAI6({ apiKey: KEY, baseURL: 'https://api.openai.com/hang/v1', maxRetries: 0 });
    await expect(client.responses.create({ model: 'gpt-5.5', input: 'x' })).rejects.toThrow();
    const [rec] = await records();
    expect(rec.status).toBe('error');
    expect(rec['error.type']).toMatch(/^[A-Za-z_]+$/);
    expect(rec['error.message']).toEqual(expect.any(String));
  });

  it('is cancelled, without a message, when the app aborts it', async () => {
    const controller = new AbortController();
    const pending = fetch('https://api.openai.com/v1/responses', { method: 'POST', body: JSON.stringify({ model: 'gpt-5.5' }), signal: controller.signal, headers: { 'content-type': 'application/json' } });
    controller.abort();
    await expect(pending).rejects.toThrow();
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'cancelled' });
    expect(rec).not.toHaveProperty('error.message');
  });
});

describe('failed answers and streams', () => {
  it('keeps the message of a stream that failed', async () => {
    const stream = await new OpenAI6({ apiKey: KEY }).responses.create({ model: 'fails-midway', input: 'x', stream: true });
    for await (const _event of stream) {
      // read to the end
    }
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'error', 'error.type': 'server_error', 'error.message': 'The model had an error.', 'gen_ai.response.id': 'resp_f' });
  });

  it('keeps the text of an answer that is not JSON', async () => {
    const r = await fetch('https://api.openai.com/v1/responses', { method: 'POST', body: JSON.stringify({ model: 'gateway', input: 'x' }), headers: { authorization: `Bearer ${KEY}` } });
    expect(await r.text()).toBe('upstream connect error');
    const [rec] = await records();
    expect(rec).toMatchObject({ status: 'error', 'error.type': 'http_502', 'error.message': 'upstream connect error' });
  });
});
