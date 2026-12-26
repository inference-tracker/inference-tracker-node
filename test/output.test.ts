// output(): what a run made, sent to /api/outputs with the key the records use.

import { afterEach, describe, expect, it } from 'vitest';
import * as tracker from '../src/index.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { post, type PostResult } from '../src/sender.js';

const sent: { url: string; key: string; body: any }[] = [];
let answers: PostResult[] = [];
const lines: string[] = [];

function start(projects = {}) {
  sent.length = 0;
  answers = [];
  tracker.init('https://k@ingest.acme.test', {
    background: false,
    attach: false,
    projects,
    flushPause: 0,
    logger: { warn: (line) => void lines.push(line) },
    post: async (url, key, body) => (sent.push({ url, key, body }), answers.shift() ?? { outcome: 'sent' }),
  });
}

afterEach(async () => {
  lines.length = 0;
});

describe('output()', () => {
  it('belongs to the current run', async () => {
    start();
    tracker.context({ runId: 'r1' }, () => {
      tracker.output('photo_2', { type: 'image', url: 'https://cdn.acme.test/2.png?sig=1' });
      tracker.output('answer', { text: 'Done', delivered: false, createdAt: new Date(1796119200_000) });
    });
    expect(await tracker.flush(5)).toBe(true);
    expect(sent.map((s) => [s.url, s.key])).toEqual([['https://ingest.acme.test/api/outputs', 'k'], ['https://ingest.acme.test/api/outputs', 'k']]);
    expect(sent[0].body).toEqual({ run_id: 'r1', output: 'photo_2', type: 'image', url: 'https://cdn.acme.test/2.png?sig=1', created_at: expect.any(Number) });
    expect(sent[1].body).toEqual({ run_id: 'r1', output: 'answer', type: 'text', text: 'Done', delivered: false, created_at: 1796119200 });
  });

  it('needs a run, never sends bytes, and calls an unknown type a file', async () => {
    start();
    tracker.output('a', { text: 'x' });
    tracker.output('b', { type: 'image', url: 'data:image/png;base64,AAAA', runId: 'r2' });
    tracker.output('c', { type: 'hologram' as never, url: 'https://cdn.acme.test/c', runId: 'r2' });
    await tracker.flush(5);
    expect(lines.join()).toContain('needs a run');
    expect(sent.map((s) => s.body.output)).toEqual(['b', 'c']);
    expect(sent[0].body.url).toBeUndefined();
    expect(sent[1].body.type).toBe('file');
  });

  it("says only what's known: the server keeps what's left out, and refuses a file that is also a text", async () => {
    start();
    tracker.context({ runId: 'r1' }, () => {
      tracker.output('a', { delivered: true });
      tracker.output(undefined, { delivered: false });
      tracker.output('b', { url: 'https://cdn.acme.test/b' });
      tracker.output('c', { type: 'image', url: 'https://cdn.acme.test/c', text: 'A cat' });
      tracker.output('d', { url: '' });
      tracker.output('e', { text: '', createdAt: NaN });
      tracker.output('f', { type: 'image', text: 'A cat' });
      tracker.output('nothing');
    });
    await tracker.flush(5);
    expect(sent.map(({ body: { run_id: _run, created_at: _at, ...rest } }) => rest)).toEqual([
      { output: 'a', delivered: true },
      { delivered: false },
      { output: 'b', type: 'file', url: 'https://cdn.acme.test/b' },
      { output: 'c', type: 'image', url: 'https://cdn.acme.test/c' },
      { output: 'd', url: '' },
      { output: 'e', type: 'text', text: '' },
      { output: 'f', type: 'image' },
    ]);
    expect(sent.every((s) => s.body.created_at > 1e9)).toBe(true);
    expect(lines.join()).toContain('needs a url');
  });

  it('is kept for later when the server is busy, and dropped when refused', async () => {
    start();
    answers = [{ outcome: 'retry', status: 503 }, { outcome: 'rejected', status: 404 }];
    tracker.output('a', { text: 'x', runId: 'r1' });
    expect(await tracker.flush(5)).toBe(false);
    expect(await tracker.flush(5)).toBe(true);
    expect(sent).toHaveLength(2);
    expect(lines.join()).toContain('an output was refused (HTTP 404)');
  });

  it('goes as plain JSON, a batch gzipped', async () => {
    const got: [unknown, string][] = [];
    const server = http.createServer(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c as Buffer);
      got.push([req.headers['content-encoding'], Buffer.concat(parts).toString()]);
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await post(url, 'k', { run_id: 'r1', text: 'Hi' }, 5);
    await post(url, 'k', { records: [] }, 5);
    server.close();
    expect(got[0]).toEqual([undefined, '{"run_id":"r1","text":"Hi"}']);
    expect(got[1][0]).toBe('gzip');
  });

  it("goes with its project's key", async () => {
    start({ support: 'https://support-key@ingest.acme.test' });
    tracker.context({ project: 'support', runId: 'r1' }, () => tracker.output('a', { text: 'x' }));
    await tracker.flush(5);
    expect(sent.map((s) => s.key)).toEqual(['support-key']);
  });
});
