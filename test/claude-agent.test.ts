import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as tracker from '../src/index.js';
import { Catcher, settle } from './harness.js';

const catcher = new Catcher();

beforeAll(async () => {
  await catcher.start();
  tracker.init(catcher.dsn(), { repo: 'acme/app', background: false });
});

afterAll(() => catcher.stop());
beforeEach(() => catcher.clear());

async function records() {
  await settle(50);
  expect(await tracker.flush(5)).toBe(true);
  return catcher.records();
}

const usage = (u: Partial<Record<string, number>>) => ({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 200000, maxOutputTokens: 64000, ...u });

function roundTrip(id: string, model: string, input: number, read: number, output: number, parent: string | null = null) {
  return [
    { type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_start', message: { id, model, usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: 0, output_tokens: 1 } } } },
    { type: 'stream_event', parent_tool_use_id: parent, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'secret' } } },
    { type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_delta', usage: { output_tokens: output } } },
    { type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_stop' } },
  ];
}

// Stands in for the SDK's query(): an async generator of the messages it gives back.
function fakeQuery(messages: unknown[]) {
  return (_args: { prompt: string; options?: Record<string, unknown> }) =>
    (async function* () {
      for (const m of messages) yield m;
    })();
}

describe('the Claude Agent SDK', () => {
  it('records each round trip, then what only the totals saw, on Bedrock', async () => {
    const messages = [
      { type: 'system', subtype: 'init', session_id: 's1' },
      ...roundTrip('msg_1', 'claude-sonnet-5-5', 10, 5000, 300),
      ...roundTrip('msg_2', 'claude-sonnet-5-5', 20, 5300, 120),
      { type: 'result', subtype: 'success', session_id: 's1', result: 'secret', modelUsage: { 'claude-sonnet-5-5': usage({ inputTokens: 30, cacheReadInputTokens: 10300, outputTokens: 420 }), 'claude-haiku-5-5': usage({ inputTokens: 900, outputTokens: 40 }) } },
    ];
    const query = tracker.claudeAgent.track(fakeQuery(messages));
    await tracker.context({ userId: 'u11', taskId: 'thread-7' }, async () => {
      for await (const _m of query({ prompt: 'secret', options: { includePartialMessages: true, env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'eu-central-1' } } }));
    });
    const recs = await records();
    expect(recs).toHaveLength(3);
    expect(recs[0]).toMatchObject({ 'gen_ai.provider.name': 'aws.bedrock', 'gen_ai.request.model': 'claude-sonnet-5-5', 'gen_ai.response.id': 'msg_1', user_id: 'u11', task_id: 'thread-7', settings: { aws_region: 'eu-central-1' }, units: { input_tokens: 5010, cached_input_tokens: 5000, output_tokens: 300 } });
    expect(recs[1]).toMatchObject({ 'gen_ai.response.id': 'msg_2', units: { output_tokens: 120 } });
    expect(recs[2]).toMatchObject({ 'gen_ai.request.model': 'claude-haiku-5-5', settings: { totals: true }, units: { input_tokens: 900, output_tokens: 40 } });
    expect(JSON.stringify(recs)).not.toContain('secret');
  });

  it('knows a model by its Bedrock name too, so its calls aren\'t counted again in the totals', async () => {
    const messages = [
      ...roundTrip('msg_1', 'claude-opus-5-5', 10, 5000, 300),
      { type: 'result', session_id: 's5', modelUsage: { 'eu.anthropic.claude-opus-5-5': usage({ inputTokens: 10, cacheReadInputTokens: 5000, outputTokens: 300 }) } },
    ];
    const query = tracker.claudeAgent.track(fakeQuery(messages));
    for await (const _m of query({ prompt: 'x', options: { includePartialMessages: true, env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'eu-central-1' } } }));
    expect((await records()).map((r) => r['gen_ai.response.id'])).toEqual(['msg_1']);
  });

  it('takes a resumed session\'s totals from where its last result left them', async () => {
    const first = [{ type: 'result', session_id: 's2', modelUsage: { 'claude-opus-5-5': usage({ inputTokens: 100, outputTokens: 10 }) } }];
    const second = [{ type: 'result', session_id: 's2', modelUsage: { 'claude-opus-5-5': usage({ inputTokens: 250, outputTokens: 30 }) } }];
    for (const [messages, options] of [[first, {}], [second, { resume: 's2' }]] as const) {
      const query = tracker.claudeAgent.track(fakeQuery(messages as unknown[]));
      for await (const _m of query({ prompt: 'x', options: { ...options, env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123' } } }));
    }
    const recs = await records();
    expect(recs.map((r) => r.units)).toEqual([{ input_tokens: 100, output_tokens: 10 }, { input_tokens: 150, output_tokens: 20 }]);
    expect(recs[0]).toMatchObject({ 'gen_ai.provider.name': 'anthropic', settings: { anthropic_auth: 'oauth' } });
  });

  it('records nothing from the totals of a resumed session it never saw', async () => {
    const query = tracker.claudeAgent.track(fakeQuery([{ type: 'result', session_id: 'unknown', modelUsage: { 'claude-opus-5-5': usage({ inputTokens: 5000 }) } }]));
    for await (const _m of query({ prompt: 'x', options: { resume: 'unknown' } }));
    expect(await records()).toHaveLength(0);
  });
});
