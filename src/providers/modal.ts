// The team's own Modal apps: web endpoints called over HTTP (recorded by init()), and functions called with Modal's
// JavaScript SDK (the modal package), wrapped with track(). The same records as the Python library's modal module.
//
// Modal bills machine time (GPU, CPU, memory) by app, not by call. Each record says which app and function ran,
// when and for how long, so the server can split an app's bill over the calls that ran on it. The model is
// "<app>/<function>" (a class method: "<app>/<Class>.<method>"), the Modal function call id ("fc-...") is the
// request id. Nothing of the arguments or the result is recorded, unless the app asks for content (content.ts).
//
// Web endpoints (https://<workspace>--<label>.modal.run/...): one "call" record per answer, with the id from Modal's
// modal-function-call-id header. A long request Modal redirects (303) until the result is ready is one record, from
// the first request to the final answer. A request that gets no answer is one record too, with the error's code and
// no id: it may have run. The model is the host's label; Modal names it "<app>-<function>", which can't be split
// where both have dashes: modal.apps(['video-app']) names the apps, and the model is then "<app>/<function>". A
// trailing "-dev" (modal serve) is dropped.
//
// The JavaScript SDK talks to Modal over gRPC, which no HTTP hook sees, so its functions are wrapped:
//
//     const generate = await inferenceTracker.modal.fromName(modal, 'video-app', 'generate');
//     await generate.remote([args]);                 // one "call" record, timing only (no call id is handed back)
//     const call = await generate.spawn([args]);     // a "start" with the call id;
//     await call.get();                              // get() is the "finish" (cancel(): "cancelled")
//
// A get({ timeoutMs }) that times out while the call still runs isn't the finish, nor one the app aborts: the call
// goes on running on Modal. remote() the app stops waiting for is "cancelled", not "error". Tracking never throws:
// a problem in it is logged and the call goes on.

import { performance } from 'node:perf_hooks';
import { activeHere } from '../client.js';
import * as code from '../code.js';
import { keep, keepsContent } from '../content.js';
import { current } from '../context.js';
import type { Exchange, Watcher } from '../http/exchange.js';
import { seconds } from '../http/exchange.js';
import * as log from '../log.js';
import { cancelled, errorMessage, errorName, newRecord, type Rec } from '../record.js';
import { emit, failure, finishOf, httpMessage, recordFor } from './common.js';

export const PROVIDER = 'modal';
export const CALL_ID_HEADER = 'modal-function-call-id';
export const CALL_ID_PARAM = '__modal_function_call_id'; // in the address Modal redirects a long web request to
const HOST_SUFFIX = '.modal.run';
const MAX_OPEN = 1000;

// --- web endpoints --------------------------------------------------------------------------------------

let appNames: string[] = [];
// Long web requests: the first request's time, kept by call id until the final answer.
const redirected = new Map<string, { startedAt: number; clock: number; code: string[] | null }>();

/** Names the team's Modal apps, so a web endpoint's model is "<app>/<function>". Adds to the names given before. */
export function apps(names: Iterable<string>): void {
  try {
    const all = new Set(appNames);
    for (const n of names ?? []) if (typeof n === 'string' && n) all.add(n);
    appNames = [...all].sort((a, b) => b.length - a.length); // longest first: "video-app-v2" before "video-app"
  } catch (error) {
    log.warn('could not read the Modal app names', error);
  }
}

export function webModel(host: string): string {
  const name = host.slice(0, -HOST_SUFFIX.length);
  const at = name.indexOf('--');
  let label = at >= 0 && name.slice(at + 2) ? name.slice(at + 2) : name;
  if (label.endsWith('-dev')) label = label.slice(0, -4);
  for (const app of appNames) {
    const prefix = `${app.toLowerCase()}-`;
    if (label.startsWith(prefix) && label.length > prefix.length) return `${app}/${label.slice(prefix.length)}`;
  }
  return label;
}

function param(query: URLSearchParams): string | null {
  return query.get(CALL_ID_PARAM) || null;
}

function webRecord(ex: Exchange, callId: string | null, input: { status: 'ok' | 'error' | 'cancelled'; errorType: string | null; errorMessage: string | null }): void {
  const first = callId ? redirected.get(callId) : undefined;
  if (callId) redirected.delete(callId);
  const now = performance.now();
  const r = recordFor(ex, { provider: PROVIDER, model: webModel(ex.host), requestId: callId, ...input });
  if (first) {
    r.startedAt = first.startedAt;
    r.durationS = seconds(now - first.clock);
    r.code = first.code && first.code.length ? first.code : r.code;
  }
  emit(r);
}

export const modalWatcher: Watcher = {
  name: 'modal',
  accepts(host) {
    return host.endsWith(HOST_SUFFIX);
  },
  wantsBody(ex) {
    // A failed answer's body says why. One that worked is read only for its content, when that's text.
    return ex.status >= 400 || (keepsContent() && ex.ok && /json|^text\//.test(ex.header('content-type') ?? ''));
  },
  seen(ex, body) {
    let callId = ex.header(CALL_ID_HEADER) || param(ex.query) || (ex.responseUrl ? param(ex.responseUrl.searchParams) : null);
    if (ex.status >= 300 && ex.status < 400) {
      try {
        callId ??= param(new URL(ex.header('location') ?? '', ex.url).searchParams);
      } catch {
        // no address to go to
      }
      if (callId && !redirected.has(callId)) {
        // Not done yet: the final answer comes from the address Modal redirects to.
        redirected.set(callId, { startedAt: ex.startedAt, clock: ex.clock, code: ex.code });
        while (redirected.size > MAX_OPEN) redirected.delete(redirected.keys().next().value as string);
      }
      return;
    }
    webRecord(ex, callId, { status: ex.ok ? 'ok' : 'error', errorType: ex.ok ? null : `http_${ex.status}`, errorMessage: httpMessage(ex, body) });
  },
  failed(ex) {
    const f = failure(ex.error);
    webRecord(ex, param(ex.query), f);
  },
};

// --- the JavaScript SDK ---------------------------------------------------------------------------------

interface Call {
  start: Rec;
  done: boolean;
}

function startRecord(model: string, settings: Record<string, unknown>, args: unknown[]): { rec: Rec; clock: number } | null {
  try {
    if (!activeHere()) return null;
    return { rec: newRecord({ provider: PROVIDER, model, phase: 'start', startedAt: Date.now() / 1000, settings: { ...settings }, input: args }, current(), code.functions()), clock: performance.now() };
  } catch (error) {
    log.warn('could not start tracking a Modal call', error);
    return null;
  }
}

/** The whole call seen here: one "call" record. */
function completed(s: { rec: Rec; clock: number }, error: unknown, failed: boolean, result?: unknown): void {
  try {
    const r = s.rec;
    r.phase = 'call';
    r.durationS = seconds(performance.now() - s.clock);
    if (failed) {
      const stopped = cancelled(error);
      r.status = stopped ? 'cancelled' : 'error';
      r.errorType = errorName(error);
      r.errorMessage = stopped ? null : errorMessage(error);
    } else {
      r.status = 'ok';
      if (keepsContent()) r.output = keep(result);
    }
    emit(r);
  } catch (e) {
    log.warn('tracking a Modal call failed', e);
  }
}

function finish(call: Call, errorType: string | null, message: string | null = null, output?: unknown): void {
  if (call.done) return;
  call.done = true;
  try {
    emit(finishOf(call.start, { requestId: call.start.requestId, status: errorType ? 'error' : 'ok', errorType, errorMessage: errorType && errorType !== 'cancelled' ? message : null, output }));
  } catch (e) {
    log.warn('tracking a Modal call failed', e);
  }
}

/** Runs the original, then `after` (which can't throw into the app), keeping what the app gets. */
async function around<T>(run: () => Promise<T>, after: (result: T | undefined, error: unknown, failed: boolean) => T | undefined): Promise<T> {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      after(undefined, error, true);
    } catch (e) {
      log.warn('tracking a Modal call failed', e);
    }
    throw error;
  }
  try {
    return (after(result, undefined, false) ?? result) as T;
  } catch (e) {
    log.warn('tracking a Modal call failed', e);
    return result;
  }
}

function trackCall<C extends object>(functionCall: C, call: Call): C {
  return new Proxy(functionCall, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      if (key === 'get') {
        return (...args: unknown[]) =>
          around(
            () => value.apply(target, args),
            (result, error, failed) => {
              // Modal's "no result yet" for get({ timeoutMs }) (a TimeoutError), or the app aborting the wait: the
              // call is still running on Modal, so it isn't finished.
              if (failed && cancelled(error)) return undefined;
              finish(call, failed ? errorName(error) : null, failed ? errorMessage(error) : null, failed ? undefined : result);
              return undefined;
            },
          );
      }
      if (key === 'cancel') {
        return (...args: unknown[]) =>
          around(
            () => value.apply(target, args),
            (_r, _e, failed) => {
              if (!failed) finish(call, 'cancelled');
              return undefined;
            },
          );
      }
      return value.bind(target);
    },
  });
}

/**
 * Wraps a Modal Function (from the modal package's client.functions.fromName(), or a Cls instance's method()) so
 * that remote() and spawn() are recorded. `model` is "<app>/<function>", as Modal names them:
 *
 *     const fn = await modal.functions.fromName('video-app', 'generate');
 *     const generate = inferenceTracker.modal.track(fn, 'video-app/generate');
 *
 *     const upscaler = await (await modal.cls.fromName('video-app', 'Upscaler')).instance();
 *     const upscale = inferenceTracker.modal.track(upscaler.method('run'), 'video-app/Upscaler.run');
 *
 * Everything else is the function's own. withOptions({ gpu }) gives a tracked function too, with the GPU noted
 * (it changes the price).
 */
export function track<F extends object>(fn: F, model: string, settings: Record<string, unknown> = {}): F {
  if (!fn || typeof fn !== 'object') return fn;
  return new Proxy(fn, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      if (key === 'remote') {
        return (...args: unknown[]) => {
          const s = startRecord(model, settings, args);
          return around(
            () => value.apply(target, args),
            (result, error, failed) => {
              if (s) completed(s, error, failed, result);
              return undefined;
            },
          );
        };
      }
      if (key === 'spawn') {
        return (...args: unknown[]) => {
          const s = startRecord(model, settings, args);
          return around(
            () => value.apply(target, args),
            (functionCall: any, error, failed) => {
              if (!s) return undefined;
              if (failed) {
                completed(s, error, true); // never got a call id: one failed (or cancelled) "call" record
                return undefined;
              }
              const id = functionCall?.functionCallId;
              s.rec.requestId = typeof id === 'string' && id ? id : null;
              emit(s.rec);
              return functionCall && typeof functionCall === 'object' ? trackCall(functionCall, { start: s.rec, done: false }) : functionCall;
            },
          );
        };
      }
      if (key === 'withOptions') {
        return (options: any, ...rest: unknown[]) => {
          const next = value.call(target, options, ...rest);
          const gpu = options?.gpu;
          return track(next, model, typeof gpu === 'string' || Array.isArray(gpu) ? { ...settings, gpu } : settings);
        };
      }
      return value.bind(target);
    },
  });
}

/**
 * client.functions.fromName(appName, name, params), tracked as "<appName>/<name>". `client` is the modal package's
 * ModalClient.
 */
export async function fromName(client: { functions: { fromName(appName: string, name: string, params?: any): Promise<any> } }, appName: string, name: string, params?: unknown): Promise<any> {
  const fn = await client.functions.fromName(appName, name, params);
  return track(fn, `${appName}/${name}`);
}
