import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as tracker from '../src/index.js';
import { cleanRepo, projectEnv } from '../src/client.js';
import { Client } from '../src/sender.js';
import { errorMessage, newRecord, toWire } from '../src/record.js';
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

  it('sends the feature and properties, and the run under the name every server reads', async () => {
    tracker.context({ userId: 'u1', feature: 'review-contract', runId: 'r1', properties: { contract_type: 'NDA', pages: 12 } }, () => {
      tracker.context({ properties: { contract_type: 'MSA', urgent: true } }, () => tracker.record({ provider: 'openai', model: 'gpt-5' }));
      tracker.record({ provider: 'openai', model: 'gpt-5' });
    });
    tracker.record({ provider: 'openai', model: 'gpt-5' });
    await flushed();
    const [inner, outer, bare] = catcher.records();
    expect(inner).toMatchObject({ task_id: 'r1', feature: 'review-contract', properties: { contract_type: 'MSA', pages: 12, urgent: true } });
    expect(outer.properties).toEqual({ contract_type: 'NDA', pages: 12 });
    expect(inner).not.toHaveProperty('run_id');
    for (const key of ['feature', 'properties', 'task_id']) expect(bare).not.toHaveProperty(key);
  });

  it('reads taskId as the old name of runId', () => {
    tracker.context({ taskId: 't1' }, () => expect(tracker.current()).toMatchObject({ runId: 't1', taskId: 't1' }));
    tracker.context({ runId: 'r2', taskId: 't2' }, () => expect(tracker.current()).toMatchObject({ runId: 'r2', taskId: 'r2' }));
  });

  it('keeps simple property values and never throws on the others', () => {
    const id = { toString: () => 'id-1' };
    const bad = { toString() { throw new Error('no'); } };
    const given = { id, bad, big: 2n ** 60n, at: new Date(0), score: 0.5, off: false, long: 'x'.repeat(1000), none: null, blank: ' ', nan: NaN, list: [1], object: { a: 1 }, fn: () => 1 };
    tracker.context({ properties: given }, () => {
      expect(tracker.current().properties).toEqual({ id: 'id-1', big: String(2n ** 60n), at: '1970-01-01T00:00:00.000Z', score: 0.5, off: false, long: 'x'.repeat(256) });
    });
    tracker.context({ userId: 'u1', properties: 'no' as any }, () => {
      expect(tracker.current().userId).toBe('u1');
      expect(tracker.current().properties).toBeUndefined();
    });
    tracker.context({ properties: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`p${i}`, i])) }, () => {
      expect(Object.keys(tracker.current().properties!)).toHaveLength(50);
    });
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

describe('error messages', () => {
  it('sends a failed call\'s message, whitespace collapsed, cut to 2,000 characters', () => {
    const r = newRecord({ provider: 'fal', model: 'fal-ai/flux/dev', status: 'error', errorType: 'http_400', errorMessage: 'bad \n\t input' }, {});
    expect(toWire(r)).toMatchObject({ 'error.message': 'bad input', 'error.type': 'http_400' });
    r.errorMessage = 'x'.repeat(2100);
    const sent = toWire(r)['error.message'] as string;
    expect(sent).toHaveLength(2000);
    expect(sent).toBe('x'.repeat(1999) + '…');
    r.errorMessage = '  ';
    expect(toWire(r)).not.toHaveProperty('error.message');
    expect(errorMessage('y'.repeat(2000))).toBe('y'.repeat(2000)); // exactly 2,000: not cut
  });

  it('reads the message of an error answer', () => {
    expect(errorMessage({ error: { code: 'invalid_value', message: 'Invalid size.' } })).toBe('Invalid size.');
    expect(errorMessage({ error: 'Invalid status code: 422' })).toBe('Invalid status code: 422');
    expect(errorMessage({ detail: 'Request timed out' })).toBe('Request timed out');
    expect(errorMessage({ detail: [{ msg: 'field required', loc: ['body'] }, { msg: 'too long' }] })).toBe('field required; too long');
    expect(errorMessage({ message: 'slow down' })).toBe('slow down');
    expect(errorMessage({ msg: 'slow down' })).toBe('slow down');
    expect(errorMessage('upstream connect error')).toBe('upstream connect error');
    for (const body of [{ error: { code: 'x' } }, { detail: [] }, { status: 500 }, '', '<html>Bad Gateway</html>', null, 42]) expect(errorMessage(body)).toBeNull();
  });

  it("reads an error's message, its cause's, or the answer it kept", () => {
    expect(errorMessage(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:443') }))).toBe('fetch failed: connect ECONNREFUSED 127.0.0.1:443');
    expect(errorMessage(Object.assign(new Error('400 status code'), { error: { message: 'Invalid size.' } }))).toBe('Invalid size.');
    expect(errorMessage(Object.assign(new Error('Request failed with status code 400'), { response: { data: { error: 'Unauthorized' } } }))).toBe('Unauthorized');
    expect(errorMessage(new Error('plain'))).toBe('plain');
    expect(errorMessage(new Error())).toBeNull();
  });

  it("takes a URL's query out", () => {
    expect(errorMessage(new Error("failed for url 'https://api.example.com/v1/x?key=SECRET&b=2' (400)"))).toBe("failed for url 'https://api.example.com/v1/x' (400)");
  });

  it('is kept on a record() made by hand', async () => {
    tracker.record({ provider: 'acme-ai', model: 'v2', status: 'error', errorType: 'refused', errorMessage: 'The prompt was refused.' });
    await flushed();
    expect(catcher.records()[0]).toMatchObject({ 'error.type': 'refused', 'error.message': 'The prompt was refused.' });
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
