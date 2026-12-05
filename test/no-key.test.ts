import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import OpenAI from 'openai';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();

const nodeFetch = globalThis.fetch;

beforeAll(async () => {
  delete process.env.INFERENCE_TRACKER_DSN;
  await net.start();
  await catcher.start();
  net.route(() => ({ json: { id: 'resp_1', object: 'response', model: 'gpt-5.5', output: [], usage: { input_tokens: 1, output_tokens: 1 } } }));
});

afterAll(async () => {
  await net.stop();
  await catcher.stop();
});

describe('without a key', () => {
  it('sends nothing, hooks nothing, and the app works as before', async () => {
    expect(tracker.init(undefined)).toBe(false);
    expect(tracker.active()).toBe(false);
    expect(globalThis.fetch).toBe(nodeFetch); // fetch isn't wrapped
    const r = await new OpenAI({ apiKey: 'sk-fake' }).responses.create({ model: 'gpt-5.5', input: 'x' });
    expect(r.id).toBe('resp_1');
    tracker.record({ provider: 'openai', model: 'gpt-5.5' });
    await settle(50);
    expect(await tracker.flush(1)).toBe(true);
    expect(catcher.batches).toHaveLength(0);
  });
});
