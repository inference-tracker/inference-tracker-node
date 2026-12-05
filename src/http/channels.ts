// The lower layer: Node's diagnostics channels, which report every request Node itself makes, without anything
// being patched.
//
// - node:http and node:https (http.client.*): what openai 4 (through node-fetch), the AWS SDK, axios and
//   google-auth's gaxios use. The request body is seen as it's written; the answer is seen as its bytes come in,
//   by looking at the answer stream's push() (the same bytes, in the same order, whoever reads them and however).
// - undici (undici:request:*), the engine behind Node's fetch: for a request the fetch wrapper didn't follow,
//   because an SDK kept a fetch from before init() (fal's default client, an openai client made at import). On
//   Node 24 the bodies are seen too; on Node 22 undici doesn't report them, so the call is recorded with what the
//   answer's headers say (provider, model from the address, request id, status, timing).

import dc from 'node:diagnostics_channel';
import { active } from '../client.js';
import * as log from '../log.js';
import { state } from '../state.js';
import { follow, type Follow } from './follow.js';

const SUBSCRIBED = Symbol.for('inference-tracker.channels');

// --- undici ---------------------------------------------------------------------------------------------

const undiciRequests = new WeakMap<object, Follow>();
let undiciBodies = false; // set on the first answer chunk undici reports: this Node's undici reports bodies

function undiciHeaders(raw: unknown): (name: string) => string | undefined {
  // undici gives headers as [name, value, name, value...] (Buffers or strings), or as one "name: value\r\n" string.
  const map = new Map<string, string>();
  try {
    if (Array.isArray(raw)) {
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const name = String(raw[i]).toLowerCase();
        const value = Array.isArray(raw[i + 1]) ? raw[i + 1].map(String).join(', ') : String(raw[i + 1]);
        if (!map.has(name)) map.set(name, value);
      }
    } else if (typeof raw === 'string') {
      for (const line of raw.split('\r\n')) {
        const at = line.indexOf(':');
        if (at > 0) map.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
      }
    }
  } catch {
    // no headers
  }
  return (name) => map.get(name);
}

function onUndiciCreate(message: any): void {
  try {
    const s = state();
    const store = s.bypass.getStore();
    if (!active() || store?.own || store?.followed) return;
    const request = message?.request;
    if (!request) return;
    const url = new URL(String(request.path ?? '/'), String(request.origin));
    const headers = undiciHeaders(request.headers);
    const body = request.body;
    const f = follow({
      method: String(request.method ?? 'GET'),
      url,
      requestHeader: headers,
      body: typeof body === 'string' || ArrayBuffer.isView(body) ? body : undefined,
    });
    if (f) undiciRequests.set(request, f);
  } catch (error) {
    log.debug('could not follow an undici request', error);
  }
}

function onUndiciBodyChunkSent(message: any): void {
  undiciRequests.get(message?.request)?.addRequestChunk(message?.chunk);
}

function onUndiciHeaders(message: any): void {
  const f = undiciRequests.get(message?.request);
  if (!f) return;
  try {
    const response = message.response;
    f.answer(Number(response?.statusCode ?? 0), undiciHeaders(response?.headers));
  } catch (error) {
    log.debug('could not read an undici answer', error);
  }
}

function onUndiciBodyChunkReceived(message: any): void {
  undiciBodies = true;
  undiciRequests.get(message?.request)?.rawChunk(message?.chunk);
}

function onUndiciTrailers(message: any): void {
  const f = undiciRequests.get(message?.request);
  if (!f) return;
  undiciRequests.delete(message.request);
  if (undiciBodies) f.rawEnd();
  else {
    if (f.wanted) {
      log.warnOnce(
        'undici-no-bodies',
        `a ${f.ex.host} call was made with a fetch kept from before init(), and this Node (${process.version}) doesn't let its answer be read there: it's recorded without usage. Call init() before the AI SDKs are imported (first thing in the entry file), or pass wrapFetch(fetch) to the SDK.`,
      );
    }
    f.noBody();
  }
}

function onUndiciError(message: any): void {
  const f = undiciRequests.get(message?.request);
  if (!f) return;
  undiciRequests.delete(message.request);
  f.fail(message?.error);
}

// --- node:http ------------------------------------------------------------------------------------------

const httpRequests = new WeakMap<object, Follow>();
const WRAPPED_WRITE = Symbol('inference-tracker.write');

function httpHeaders(request: any): (name: string) => string | undefined {
  return (name) => {
    const value = request.getHeader?.(name);
    if (value === undefined || value === null) return undefined;
    return Array.isArray(value) ? value.join(', ') : String(value);
  };
}

function onHttpRequest(message: any, early: boolean): void {
  try {
    const s = state();
    const store = s.bypass.getStore();
    if (!active() || store?.own) return;
    const request = message?.request;
    if (!request || httpRequests.has(request)) return;
    const protocol = String(request.protocol ?? 'http:');
    const host = String(request.host ?? request.getHeader?.('host') ?? '');
    if (!host) return;
    const url = new URL(String(request.path ?? '/'), `${protocol}//${host}`);
    const f = follow({
      method: String(request.method ?? 'GET'),
      url,
      requestHeader: httpHeaders(request),
      code: store?.code,
    });
    if (!f) return;
    httpRequests.set(request, f);
    if (early && !request[WRAPPED_WRITE]) {
      // The body as it's written: the same arguments go on to the request's own write() and end().
      request[WRAPPED_WRITE] = true;
      const write = request.write;
      const end = request.end;
      request.write = function (chunk: unknown, ...rest: unknown[]) {
        if (typeof chunk !== 'function') f.addRequestChunk(chunk);
        return write.call(this, chunk, ...rest);
      };
      request.end = function (chunk: unknown, ...rest: unknown[]) {
        if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') f.addRequestChunk(chunk);
        return end.call(this, chunk, ...rest);
      };
    }
  } catch (error) {
    log.debug('could not follow an http request', error);
  }
}

function onHttpResponse(message: any): void {
  const request = message?.request;
  const response = message?.response;
  const f = request ? httpRequests.get(request) : undefined;
  if (!f || !response) return;
  try {
    const wanted = f.answer(Number(response.statusCode ?? 0), (name) => {
      const value = response.headers?.[name];
      return Array.isArray(value) ? value.join(', ') : value === undefined ? undefined : String(value);
    });
    if (!wanted) return;
    // Every byte of the body goes through the stream's push(), before anyone can read it, however they read it.
    const push = response.push;
    response.push = function (chunk: unknown, encoding?: unknown) {
      try {
        if (chunk === null) f.rawEnd();
        else if (chunk !== undefined) f.rawChunk(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array));
      } catch {
        // never in the app's way
      }
      return push.call(this, chunk, encoding);
    };
    response.once('close', () => f.rawEnd()); // cut off: what came counts (a no-op once it ended)
  } catch (error) {
    log.debug('could not read an http answer', error);
    f.noBody();
  }
}

function onHttpError(message: any): void {
  const f = message?.request ? httpRequests.get(message.request) : undefined;
  if (f) f.fail(message?.error);
}

// --- subscribing ------------------------------------------------------------------------------------------

function subscribe(name: string, fn: (message: unknown) => void): void {
  try {
    dc.subscribe(name, fn as dc.ChannelListener);
  } catch (error) {
    log.debug(`couldn't subscribe to ${name}`, error);
  }
}

/** Subscribes once per process (all copies of this library share it). */
export function attachChannels(): void {
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[SUBSCRIBED]) return;
  g[SUBSCRIBED] = true;
  subscribe('undici:request:create', onUndiciCreate);
  subscribe('undici:request:bodyChunkSent', onUndiciBodyChunkSent);
  subscribe('undici:request:headers', onUndiciHeaders);
  subscribe('undici:request:bodyChunkReceived', onUndiciBodyChunkReceived);
  subscribe('undici:request:trailers', onUndiciTrailers);
  subscribe('undici:request:error', onUndiciError);
  // http.client.request.created (Node 22.12 and later) comes while the request is made: the app's stack, and the
  // body as it's written. Older Nodes only have .start, later: no body, so no model or settings from it.
  subscribe('http.client.request.created', (m) => onHttpRequest(m, true));
  subscribe('http.client.request.start', (m) => onHttpRequest(m, false));
  subscribe('http.client.response.finish', onHttpResponse);
  subscribe('http.client.request.error', onHttpError);
}
