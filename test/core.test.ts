import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as tracker from '../src/index.js';
import { cleanRepo, projectEnv } from '../src/client.js';
import { Client } from '../src/sender.js';
import { newRecord } from '../src/record.js';
import { Catcher, settle } from './harness.js';

const catcher = new Catcher();

beforeAll(async () => {
  await catcher.start();
  delete process.env.INFERENCE_TRACKER_DSN;
  process.env.INFERENCE_TRACKER_DSN_BILLING = catcher.dsn('billing-key');
  tracker.init(catcher.dsn('main-key'), { repo: 'https://github.com/acme/app.git', environment: 'prod', background: false, projects: { support: catcher.dsn('support-key'), billing: 'not a dsn', nowhere: null } });
});

afterAll(() => catcher.stop());
beforeEach(() => {
  catcher.clear();
  catcher.status = 200;
});

async function flushed() {
  await settle(10);
  expect(await tracker.flush(5)).toBe(true);
}

describe('the connection string and init()', () => {
  it('reads the key and the address', () => {
    expect(tracker.parseDsn('https://abc123@track.example.com')).toEqual({ url: 'https://track.example.com/api/ingest', key: 'abc123' });
    expect(tracker.parseDsn('http://k@127.0.0.1:9000/custom')).toEqual({ url: 'http://127.0.0.1:9000/custom', key: 'k' });
    for (const bad of ['', 'track.example.com', 'https://track.example.com', 'ftp://k@x', 'https://k:p@x', null, 42]) expect(tracker.parseDsn(bad as any)).toBeNull();
  });

  it('cleans the repo', () => {
    expect(cleanRepo('acme/app')).toBe('acme/app');
    expect(cleanRepo('git@github.com:acme/app.git')).toBe('acme/app');
    expect(cleanRepo('https://github.com/acme/app/')).toBe('acme/app');
    expect(cleanRepo('not a repo')).toBeNull();
  });

  it('names the environment variable of a project', () => {
    expect(projectEnv('support')).toBe('INFERENCE_TRACKER_DSN_SUPPORT');
    expect(projectEnv('customer-support')).toBe('INFERENCE_TRACKER_DSN_CUSTOMER_SUPPORT');
  });

  it('is the same version as package.json', () => {
    expect(tracker.VERSION).toBe(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  });

  it('is safe to call again with the same values', () => {
    expect(tracker.init(catcher.dsn('main-key'), { repo: 'https://github.com/acme/app.git', environment: 'prod', background: false, projects: { support: catcher.dsn('support-key'), billing: 'not a dsn', nowhere: null } })).toBe(true);
  });
});

describe('record() and context()', () => {
  it('sends a general record with who it was for and the functions that made it', async () => {
    function draftCaption() {
      tracker.record({ provider: 'higgsfield', model: 'soul/standard', requestId: 'r1', phase: 'start', settings: { resolution: '1080p' } });
    }
    tracker.context({ userId: 'u1', taskId: 't1', callName: 'caption' }, draftCaption);
    await flushed();
    const [batch] = catcher.batches;
    expect(batch).toMatchObject({ sdk: { name: 'inference-tracker-node', version: tracker.VERSION }, app: '', environment: 'prod', repo: 'acme/app', lost: 0 });
    const [rec] = batch.records;
    expect(rec).toMatchObject({ phase: 'start', 'gen_ai.provider.name': 'higgsfield', 'gen_ai.request.model': 'soul/standard', 'gen_ai.response.id': 'r1', user_id: 'u1', task_id: 't1', call_name: 'caption', settings: { resolution: '1080p' } });
    expect(rec['code.functions'][0]).toBe('test.core.test.draftCaption');
    expect(typeof rec.id).toBe('string');
    expect(typeof rec.recorded_at).toBe('number');
    expect(rec).not.toHaveProperty('project');
  });

  it('nests: an inner block adds to the outer one, and the outer one is back after it', async () => {
    await tracker.context({ userId: 'u1', taskId: 'outer' }, async () => {
      await tracker.context({ taskId: 'inner' }, async () => {
        await settle(1);
        expect(tracker.current()).toMatchObject({ userId: 'u1', taskId: 'inner' });
      });
      expect(tracker.current()).toMatchObject({ userId: 'u1', taskId: 'outer' });
    });
    expect(tracker.current().userId).toBeUndefined();
  });

  it('trims long values and ignores empty ones', () => {
    tracker.context({ userId: 'x'.repeat(1000), taskId: '' }, () => {
      expect(tracker.current().userId).toHaveLength(256);
      expect(tracker.current().taskId).toBeUndefined();
    });
  });

  it('flushes at the end of a block with flush: true, as a serverless handler needs', async () => {
    await tracker.context({ userId: 'u2', flush: true }, async () => {
      await settle(1);
      tracker.record({ provider: 'fal', model: 'fal-ai/flux/dev' });
    });
    expect(catcher.records()).toHaveLength(1);
  });
});

describe('projects', () => {
  it("sends a project's calls with its own key, and the rest with the main one", async () => {
    tracker.record({ provider: 'openai', model: 'gpt-5.5' });
    tracker.context({ project: 'support', userId: 'customer-1' }, () => tracker.record({ provider: 'openai', model: 'gpt-5.5-mini' }));
    tracker.context({ project: 'billing' }, () => tracker.record({ provider: 'openai', model: 'gpt-5.5-nano' }));
    await flushed();
    expect(catcher.records('main-key').map((r) => r['gen_ai.request.model'])).toEqual(['gpt-5.5']);
    expect(catcher.records('support-key')).toEqual([expect.objectContaining({ 'gen_ai.request.model': 'gpt-5.5-mini', user_id: 'customer-1' })]);
    // billing's string came from INFERENCE_TRACKER_DSN_BILLING, which wins over the one passed
    expect(catcher.records('billing-key').map((r) => r['gen_ai.request.model'])).toEqual(['gpt-5.5-nano']);
  });

  it('never sends a call of a project without a string with another key', async () => {
    tracker.context({ project: 'nowhere' }, () => tracker.record({ provider: 'openai', model: 'gpt-5.5' }));
    tracker.context({ project: 'typo' }, () => tracker.record({ provider: 'openai', model: 'gpt-5.5' }));
    await flushed();
    expect(catcher.records()).toHaveLength(0);
  });
});

describe('the sender', () => {
  const rec = (model: string) => newRecord({ provider: 'openai', model }, {});

  it('retries a busy server and counts what a refused batch lost', async () => {
    const client = new Client({ url: `http://127.0.0.1:${catcher.port}/api/ingest`, key: 'k' }, { background: false, firstRetryDelay: 0.05 });
    catcher.status = 400;
    client.record(rec('a'));
    await client.shutdown(2); // refused: dropped and counted, not retried
    expect(client.lost).toBe(1);
    catcher.status = 503;
    const second = new Client({ url: `http://127.0.0.1:${catcher.port}/api/ingest`, key: 'k' }, { background: false, firstRetryDelay: 0.05 });
    second.record(rec('b'));
    setTimeout(() => (catcher.status = 200), 120);
    await second.shutdown(3);
    expect(catcher.records().map((r) => r['gen_ai.request.model'])).toEqual(['b']);
  });

  it('tells the server in the next batch how many records were lost', async () => {
    const client = new Client({ url: `http://127.0.0.1:${catcher.port}/api/ingest`, key: 'k' }, { background: false });
    catcher.status = 400;
    client.record(rec('a'));
    client.record(rec('b'));
    await client.flush(2);
    catcher.status = 200;
    client.record(rec('c'));
    expect(await client.flush(2)).toBe(true);
    expect(catcher.batches.at(-1)).toMatchObject({ lost: 2, records: [expect.objectContaining({ 'gen_ai.request.model': 'c' })] });
    expect(client.lost).toBe(0);
  });

  it("doesn't keep the app waiting on a server that's down: a failed flush pauses flushes", async () => {
    const client = new Client({ url: 'http://127.0.0.1:1/api/ingest', key: 'k' }, { background: false, flushPause: 60 });
    client.record(rec('a'));
    const t = Date.now();
    expect(await client.flush(1)).toBe(false);
    expect(client.paused()).toBe(true);
    expect(await client.flush(1)).toBe(false); // paused: returns at once
    expect(Date.now() - t).toBeLessThan(1500);
    expect(client.pending()).toBe(1); // kept for the background sender
  });

  it('drops the oldest past maxQueue and counts them', () => {
    const client = new Client({ url: 'http://127.0.0.1:1/api/ingest', key: 'k' }, { background: false, maxQueue: 2 });
    for (const m of ['a', 'b', 'c']) client.record(rec(m));
    expect(client.pending()).toBe(2);
    expect(client.lost).toBe(1);
  });
});
