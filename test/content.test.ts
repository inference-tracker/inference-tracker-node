// What was sent and what came back: kept only when asked for, without files, headers or keys, and never too big.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { fal as falClient } from '@fal-ai/client';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import OpenAI6 from 'openai6';
import * as tracker from '../src/index.js';
import { keep, LIMIT, size } from '../src/content.js';
import { parseJson } from '../src/http/exchange.js';
import { Client } from '../src/sender.js';
import { newRecord } from '../src/record.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();
const PNG = Buffer.concat([Buffer.from('\x89PNG'), Buffer.alloc(1_500_000, 'x')]).toString('base64');
const PICTURE = `[file left out: image/png, ${Math.round((PNG.length * 3) / 4)} bytes]`;
const KEY = `sk-proj-${'a1B2'.repeat(10)}`;

const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };
const chunk = (delta: object, extra = {}) => ({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'gpt-6.1', choices: [{ index: 0, delta, ...extra }] });

beforeAll(async () => {
  await net.start();
  await catcher.start();
  net.route((r) => {
    if (r.path.endsWith('/chat/completions')) {
      if (r.json().stream) return { sse: [chunk({ role: 'assistant', content: 'Hel' }), chunk({ content: 'lo' }), chunk({ tool_calls: [{ index: 0, function: { name: 'f', arguments: '{"a"' } }] }), chunk({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }, { finish_reason: 'stop' })] };
      return { json: { id: 'chatcmpl-1', object: 'chat.completion', model: 'gpt-6.1', choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }], usage } };
    }
    if (r.path.endsWith('/responses')) {
      const response = { id: 'resp_1', object: 'response', model: 'gpt-6.1', instructions: 'long', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello' }] }], usage: { input_tokens: 1, output_tokens: 1 } };
      return r.json().stream ? { sse: [{ type: 'response.created', response: { ...response, output: [] } }, { type: 'response.completed', response }] } : { json: response };
    }
    if (r.path.endsWith('/images/generations')) return { json: { created: 1, data: [{ b64_json: PNG }] } };
    if (r.host === 'api.anthropic.com') {
      return {
        sse: [
          { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], usage: { input_tokens: 1, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'f', input: {} } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":"Izmir"}' } },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
          { type: 'message_stop' },
        ],
      };
    }
    if (r.path.includes(':streamGenerateContent')) return { sse: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }] }, { candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }], responseId: 'r1', usageMetadata: { promptTokenCount: 1 } }] };
    if (r.host === 'queue.fal.run') {
      if (r.method === 'POST') return { json: { request_id: 'req-1', status_url: 'https://queue.fal.run/fal-ai/flux/requests/req-1/status', response_url: 'https://queue.fal.run/fal-ai/flux/requests/req-1' } };
      if (r.path.endsWith('/status') || r.path.includes('/status?')) return { json: { status: 'COMPLETED' } };
      return { json: { images: [{ url: 'https://fal.media/x.png' }] } };
    }
    return undefined;
  });
  tracker.init(catcher.dsn(), { background: false, content: true });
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

describe('content on a record', () => {
  const messages = [{ role: 'user' as const, content: 'Merhaba' }];

  it('keeps the words near a file, and words without spaces', () => {
    const short = 'AAAA'.repeat(30);
    expect(keep(`Look: data:image/png;base64,${short} what is this?`)).toBe('Look: [file left out: image/png, 90 bytes] what is this?');
    const words = ['apple', 'banana', 'cherry'].join('\n').concat('\n').repeat(40);
    expect(keep(words)).toBe(words);
    // A big body, read with its media cut out: a long text in a language without spaces isn't media.
    const text = '東京の天気は晴れです。'.repeat(400);
    const body = parseJson(JSON.stringify({ text, image: `data:image/png;base64,${PNG}` }));
    expect(body.text).toBe(text);
    expect(body.image).toMatch(/^\[file left out: image\/png, \d+ bytes\]$/);
  });

  it('OpenAI: chat, streamed or not, responses, images; never a header', async () => {
    const client = new OpenAI6({ apiKey: KEY, defaultHeaders: { 'x-secret': 'no' } });
    await client.chat.completions.create({ model: 'gpt-6.1', messages, temperature: 0.5 });
    for await (const _ of await client.chat.completions.create({ model: 'gpt-6.1', messages, stream: true })) void _;
    await client.responses.create({ model: 'gpt-6.1', input: 'Hi' });
    for await (const _ of await client.responses.create({ model: 'gpt-6.1', input: 'Hi', stream: true })) void _;
    await client.images.generate({ model: 'gpt-image-2', prompt: 'a cat' });
    const [chat, streamed, response, streamedResponse, image] = await records();
    expect(chat.input).toEqual({ messages, temperature: 0.5 });
    expect(chat.output).toEqual({ choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] });
    expect(streamed.output).toEqual({ choices: [{ index: 0, content: 'Hello', tool_calls: [{ name: 'f', arguments: '{"a":1}' }], finish_reason: 'stop' }] });
    expect(response.output).toEqual([{ type: 'message', content: [{ type: 'output_text', text: 'Hello' }] }]);
    expect(streamedResponse.output).toEqual(response.output);
    expect(image.output).toEqual({ data: [{ b64_json: PICTURE.replace('image/png', 'unknown type') }] });
    expect(JSON.stringify(catcher.batches)).not.toMatch(/x-secret|sk-proj-a1B2a1B2a/);
  });

  it('is there for node:http too (openai 4)', async () => {
    await new OpenAI({ apiKey: KEY }).chat.completions.create({ model: 'gpt-6.1', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }] }] });
    const [r] = await records();
    expect(r.input).toEqual({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: PICTURE } }] }] });
  });

  it('Anthropic, Gemini and fal', async () => {
    const stream = new Anthropic({ apiKey: KEY }).messages.stream({ model: 'claude-opus-5-6', max_tokens: 10, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }] });
    await stream.finalMessage();
    for await (const _ of await new GoogleGenAI({ apiKey: 'test' }).models.generateContentStream({ model: 'gemini-3-flash', contents: 'Hi' })) void _;
    falClient.config({ credentials: 'key' });
    await falClient.subscribe('fal-ai/flux/dev', { input: { prompt: 'a cat' }, pollInterval: 5 } as never);
    const [claude, gemini, start, finish] = await records();
    expect(claude.input.messages[0].content[0].source).toEqual({ type: 'base64', media_type: 'image/png', data: PICTURE });
    expect(claude.output).toEqual({ content: [{ type: 'text', text: 'Hello' }, { type: 'tool_use', id: 't1', name: 'f', input: '{"city":"Izmir"}' }], stop_reason: 'tool_use' });
    expect(gemini.output).toEqual({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }] });
    expect(start).toMatchObject({ phase: 'start', input: { prompt: 'a cat' } });
    expect(start.output).toBeUndefined();
    expect(finish).toMatchObject({ phase: 'finish', output: { images: [{ url: 'https://fal.media/x.png' }] } });
  });

  it('a call recorded by hand', async () => {
    tracker.record({ provider: 'x', model: 'm', status: 'ok', input: { prompt: 'Hi', apiKey: 'abc' }, output: 'Hello' });
    expect((await records())[0]).toMatchObject({ input: { prompt: 'Hi', apiKey: '[key left out]' }, output: 'Hello' });
  });
});

describe('without content', () => {
  it('no record has any, and the variable wins over the code', async () => {
    tracker.init(catcher.dsn(), { background: false });
    await new OpenAI6({ apiKey: KEY }).responses.create({ model: 'gpt-6.1', input: 'Hi' });
    tracker.record({ provider: 'x', model: 'm', input: 'private', output: 'private' });
    process.env.INFERENCE_TRACKER_CONTENT = '0';
    tracker.init(catcher.dsn(), { background: false, content: true });
    tracker.record({ provider: 'x', model: 'm', input: 'private' });
    process.env.INFERENCE_TRACKER_CONTENT = '1';
    tracker.init(catcher.dsn(), { background: false });
    tracker.record({ provider: 'x', model: 'm', input: 'kept' });
    delete process.env.INFERENCE_TRACKER_CONTENT;
    const all = await records();
    expect(all.map((r) => [r.input, r.output])).toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined], ['kept', undefined]]);
  });
});

describe('keep()', () => {
  it('leaves files, headers and keys out', () => {
    expect(
      keep({
        headers: { authorization: 'x' },
        api_key: 'abc',
        openaiApiKey: 'abc',
        config: { password: 'hunter2', max_tokens: 100, keywords: ['a'] },
        prompt: `Use ${KEY} and Bearer ${'t'.repeat(30)} please`,
        url: 'https://bucket.acme.test/a.png?X-Amz-Signature=abc&w=1 https://api.acme.test/a?api_key=abcdef&w=1',
        plain: 'https://cdn.acme.test/a.png?w=200',
        file: Buffer.alloc(20_000),
        blob: new Blob(['x'.repeat(3000)], { type: 'audio/mpeg' }),
        embedding: Array(1536).fill(0.1),
        when: new Date(0),
      }),
    ).toEqual({
      api_key: '[key left out]',
      openaiApiKey: '[key left out]',
      config: { password: '[key left out]', max_tokens: 100, keywords: ['a'] },
      prompt: 'Use [key left out] and [key left out] please',
      url: 'https://bucket.acme.test/a.png?X-Amz-Signature=abc&w=1 https://api.acme.test/a?api_key=[key left out]&w=1',
      plain: 'https://cdn.acme.test/a.png?w=200',
      file: '[file left out: unknown type, 20000 bytes]',
      blob: '[file left out: audio/mpeg, 3000 bytes]',
      embedding: '[1536 numbers left out]',
      when: '1970-01-01T00:00:00.000Z',
    });
  });

  it('cuts the longest texts first, and always fits', () => {
    const kept = keep({ system: 'so '.repeat(70_000), question: 'What is this?' }) as any;
    expect(size(kept)).toBeLessThanOrEqual(LIMIT);
    expect(kept.question).toBe('What is this?');
    expect(kept.system).toContain('\n[194000 characters left out]\n');
    const many = keep(Array.from({ length: 5000 }, (_, i) => ({ role: 'user', content: `message ${i} ${'word '.repeat(20)}` }))) as any[];
    expect(size(many)).toBeLessThanOrEqual(LIMIT);
    expect(many[0].content).toMatch(/^message 0/);
    expect(size(keep('ş'.repeat(200_000)))).toBeLessThanOrEqual(LIMIT);
  });

  it('never throws', () => {
    const loop: any = { a: 1 };
    loop.loop = loop;
    const bad = new Proxy({}, { ownKeys: () => { throw new Error('no'); } });
    expect(keep(loop)).toEqual({ a: 1, loop: '[...]' });
    expect(keep({ bad })).toBeUndefined();
    expect(keep({ n: 10n, f: () => 1, nan: NaN })).toEqual({ n: '10', nan: null });
  });
});

describe('sending content', () => {
  it('goes in smaller batches, is left out past what may wait, and never goes to the log', async () => {
    const batches: any[][] = [];
    let outcome: 'sent' | 'rejected' = 'sent';
    const client = new Client({ url: 'https://ingest.acme.test/api/ingest', key: 'k' }, { background: false, post: async (_u, _k, body: any) => (batches.push(body.records), { outcome }) });
    const rec = (i: number, n: number) => Object.assign(newRecord({ provider: 'x', model: 'm' }), { id: String(i), input: 'x'.repeat(n), output: 'y'.repeat(n) });
    for (let i = 0; i < 100; i++) client.record(rec(i, 60_000));
    expect(await client.flush(5)).toBe(true);
    expect(batches.flat()).toHaveLength(100);
    expect(batches).toHaveLength(3);
    batches.length = 0;
    for (let i = 0; i < 300; i++) client.record(rec(i, 60_000));
    await client.flush(5);
    expect(batches.flat().filter((r) => r.input === undefined).length).toBeGreaterThan(0);

    const lines: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => void lines.push(line);
    outcome = 'rejected';
    client.record(rec(1, 10));
    await client.flush(5);
    console.warn = warn;
    expect(lines.join()).toContain('inference_tracker.unsent');
    expect(lines.join()).not.toContain('xxxxxxxxxx');
  });
});
