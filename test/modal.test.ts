// Modal: web endpoints over fetch, with Modal's servers stood in by a fake, and the JavaScript SDK's functions
// through a stand-in shaped like the modal package's (0.12: Function_.remote/spawn, FunctionCall.get/cancel), which
// talks gRPC and can't be faked on the network here. Nothing here calls Modal.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as tracker from '../src/index.js';
import { Catcher, FakeNetwork, settle } from './harness.js';

const net = new FakeNetwork();
const catcher = new Catcher();
const HOST = 'acme--video-app-generate.modal.run';
let polls = 0;

beforeAll(async () => {
  await net.start();
  await catcher.start();
  net.route((r) => {
    if (!r.host.endsWith('.modal.run')) return undefined;
    const url = new URL(r.path, `https://${r.host}`);
    if (url.pathname === '/broken') return { status: 500, json: { detail: 'Generation  failed: out of memory' }, headers: { 'modal-function-call-id': 'fc-broken' } };
    if (url.pathname === '/long') {
      // Modal's long requests: 303 to the same address with the call id, until the result is ready.
      if (polls++ < 2) return { status: 303, headers: { location: `https://${r.host}/long?__modal_function_call_id=fc-long` }, json: {} };
      return { json: { video: 'https://cdn.example.com/secret.mp4' } };
    }
    return { json: { video: 'https://cdn.example.com/secret.mp4' }, headers: { 'modal-function-call-id': 'fc-web-1' } };
  });
  tracker.init(catcher.dsn(), { repo: 'acme/app', background: false });
});

afterAll(async () => {
  await net.stop();
  await catcher.stop();
});

beforeEach(() => {
  catcher.clear();
  polls = 0;
});

async function records() {
  await settle(100);
  expect(await tracker.flush(5)).toBe(true);
  return catcher.records();
}

describe('Modal web endpoints', () => {
  it('records a call with the function call id, named by the app once modal.apps() knows it', async () => {
    await tracker.context({ userId: 'u1' }, () => fetch(`https://${HOST}/`, { method: 'POST', body: JSON.stringify({ prompt: 'secret' }) }));
    tracker.modal.apps(['video-app']);
    await fetch(`https://${HOST}/`, { method: 'POST', body: '{}' });
    await fetch('https://acme--video-app-generate-dev.modal.run/', { method: 'POST', body: '{}' });
    const recs = await records();
    expect(recs.map((r) => [r['gen_ai.provider.name'], r.phase, r['gen_ai.request.model'], r['gen_ai.response.id'], r.status])).toEqual([
      ['modal', 'call', 'video-app-generate', 'fc-web-1', 'ok'],
      ['modal', 'call', 'video-app/generate', 'fc-web-1', 'ok'],
      ['modal', 'call', 'video-app/generate', 'fc-web-1', 'ok'],
    ]);
    expect(recs[0].user_id).toBe('u1');
    expect(JSON.stringify(recs)).not.toContain('secret');
  });

  it('records a failed answer with its message, and one without an answer with the error', async () => {
    await fetch(`https://${HOST}/broken`, { method: 'POST', body: '{}' });
    net.route((r) => (r.host === 'acme--hangs.modal.run' ? { hangUp: true } : undefined));
    await expect(fetch('https://acme--hangs.modal.run/', { method: 'POST', body: '{}' })).rejects.toThrow();
    const recs = await records();
    expect(recs[0]).toMatchObject({ 'gen_ai.response.id': 'fc-broken', status: 'error', 'error.type': 'http_500', 'error.message': 'Generation failed: out of memory' });
    expect(recs[1]).toMatchObject({ 'gen_ai.request.model': 'hangs', status: 'error' });
    expect(recs[1]['error.message']).toEqual(expect.any(String));
  });

  it('records a long request Modal redirects as one call, from the first request to the final answer', async () => {
    await fetch(`https://${HOST}/long`, { method: 'POST', body: '{}' }); // fetch follows the redirects: one exchange
    polls = 0;
    // Followed by hand (redirect: 'manual', as some clients do): the 303s are kept, the final answer records.
    let url = `https://${HOST}/long`;
    for (;;) {
      const r = await fetch(url, { method: 'GET', redirect: 'manual' });
      if (r.status !== 303) break;
      url = r.headers.get('location')!;
    }
    const recs = await records();
    expect(recs.map((r) => [r['gen_ai.request.model'], r['gen_ai.response.id'] ?? null, r.status])).toEqual([
      ['video-app/generate', 'fc-long', 'ok'],
      ['video-app/generate', 'fc-long', 'ok'],
    ]);
  });
});

// --- the JavaScript SDK -------------------------------------------------------------------------------------

class TimeoutError extends Error {
  name = 'TimeoutError';
}
class RemoteError extends Error {
  name = 'RemoteError';
}

let next = 0;
class FakeFunctionCall {
  constructor(readonly functionCallId: string, private readonly outcome: 'ok' | 'fails' | 'slow') {}
  async get(params: { timeoutMs?: number } = {}) {
    if (this.outcome === 'slow' && params.timeoutMs !== undefined) throw new TimeoutError('Operation timed out');
    if (this.outcome === 'fails') throw new RemoteError('ValueError: bad   input');
    return { video: 'https://cdn.example.com/secret.mp4' };
  }
  async cancel() {}
}
class FakeFunction {
  constructor(readonly functionId: string, readonly options: Record<string, unknown> = {}) {}
  async remote(args: any[] = []) {
    if (args[0] === 'fail') throw new RemoteError('RuntimeError: CUDA error');
    return 'secret result';
  }
  async spawn(args: any[] = []) {
    return new FakeFunctionCall(`fc-${++next}`, args[0] === 'fail' ? 'fails' : args[0] === 'slow' ? 'slow' : 'ok');
  }
  withOptions(options: Record<string, unknown>) {
    return new FakeFunction(this.functionId, options);
  }
  async getWebUrl() {
    return undefined;
  }
}
const client = { functions: { fromName: async (_app: string, _name: string) => new FakeFunction('fu-1') } };

describe("Modal's JavaScript SDK", () => {
  it('records remote() as one call, and a failed one with its message', async () => {
    const generate = await tracker.modal.fromName(client, 'video-app', 'generate');
    await tracker.context({ userId: 'u2' }, async () => {
      expect(await generate.remote(['x'])).toBe('secret result'); // the app gets the result, unchanged
      await expect(generate.remote(['fail'])).rejects.toThrow('CUDA error');
    });
    expect(await generate.getWebUrl()).toBeUndefined(); // the rest is the function's own
    const recs = await records();
    expect(recs.map((r) => [r.phase, r['gen_ai.request.model'], r['gen_ai.response.id'] ?? null, r.status, r['error.type'] ?? null, r['error.message'] ?? null, r.user_id])).toEqual([
      ['call', 'video-app/generate', null, 'ok', null, null, 'u2'],
      ['call', 'video-app/generate', null, 'error', 'RemoteError', 'RuntimeError: CUDA error', 'u2'],
    ]);
    expect(recs[0].duration_s).toEqual(expect.any(Number));
    expect(JSON.stringify(recs)).not.toContain('secret');
  });

  it('records spawn() as a start with the call id, and get() or cancel() as the finish', async () => {
    const generate = tracker.modal.track(new FakeFunction('fu-1').withOptions({ gpu: 'H100' }), 'video-app/generate');
    const gpu = tracker.modal.track(new FakeFunction('fu-1'), 'video-app/generate').withOptions({ gpu: 'A100' });
    const ok = await tracker.context({ userId: 'u3' }, () => gpu.spawn(['x']));
    expect(await ok.get()).toEqual({ video: 'https://cdn.example.com/secret.mp4' });
    const failed = await generate.spawn(['fail']);
    await expect(failed.get()).rejects.toThrow();
    const slow = await generate.spawn(['slow']);
    await expect(slow.get({ timeoutMs: 1 })).rejects.toThrow(); // still running on Modal: not the finish
    await slow.cancel();
    const recs = await records();
    const id = (r: any) => r['gen_ai.response.id'];
    expect(recs.map((r) => [r.phase, id(r), r.status ?? null, r['error.type'] ?? null, r['error.message'] ?? null])).toEqual([
      ['start', ok.functionCallId, null, null, null],
      ['finish', ok.functionCallId, 'ok', null, null],
      ['start', failed.functionCallId, null, null, null],
      ['finish', failed.functionCallId, 'error', 'RemoteError', 'ValueError: bad input'],
      ['start', slow.functionCallId, null, null, null],
      ['finish', slow.functionCallId, 'error', 'cancelled', null],
    ]);
    expect(recs[0]).toMatchObject({ user_id: 'u3', settings: { gpu: 'A100' } });
    expect(recs[1]).toMatchObject({ user_id: 'u3' });
  });
});
