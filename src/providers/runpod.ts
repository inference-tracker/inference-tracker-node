// RunPod serverless endpoints (https://api.runpod.ai/v2/<endpoint id>/...), whatever sends the request: runpod-sdk
// (its Endpoint's run, runSync, status, statusSync, stream and cancel use fetch), fetch, axios. The same records
// as the Python library's runpod module.
//
// How RunPod's serverless API works (docs.runpod.io/serverless/endpoints/operation-reference): a job is sent with
// POST /v2/<endpoint>/run, which answers { id, status: "IN_QUEUE" } at once, or with POST /runsync, which waits and
// answers with the result, or with the job still IN_QUEUE / IN_PROGRESS when the wait ran out. The app then asks
// GET /status/<id> (or /status-sync/<id>, which waits, or /stream/<id>) until the status is COMPLETED, FAILED,
// CANCELLED or TIMED_OUT. An ended job's answer carries delayTime (in the queue) and executionTime (on a worker), in
// milliseconds.
//
// - /run: a "start" record with the job id as request id; the status answer that says the job ended is the
//   "finish": ok, or "failed" / "timed_out" with RunPod's error message, or "cancelled". POST /cancel/<id> finishes
//   it as "cancelled".
// - /runsync answered with the ended job: one "call" record. One answered while the job still runs: a "start",
//   finished by the status answer as for /run.
// - A /run or /runsync RunPod refused: one "call" record with "http_<status>" and its message; one that got no
//   answer: one "call" record with the error's code ("cancelled" when the app stopped waiting). It may have run.
// - A job sent from another process and seen ended here (its status or a cancel): a "finish" of its own, once,
//   which the server joins to the start by the job id.
// - Jobs answered to a webhook aren't seen ending: runpod.webhook(body) records that finish.
//
// Units on the finish: delay_seconds and execution_seconds. The model is the endpoint id. Nothing of the input or
// output is recorded (unless the app asks for content), only the job's policy settings (executionTimeout, lowPriority,
// ttl). Health, purge-queue,
// retry and other paths pass through unseen. The OpenAI-compatible route (/v2/<endpoint>/openai/v1) is the openai
// watcher's, recorded as provider "runpod" with the endpoint id in the settings.

import { activeHere } from '../client.js';
import { context, current, type Context } from '../context.js';
import { isObject, type Exchange, type Watcher } from '../http/exchange.js';
import { performance } from 'node:perf_hooks';
import * as log from '../log.js';
import { cancelled, errorMessage, errorName, newRecord, type Rec } from '../record.js';
import { emit, failure, finishOf, httpMessage, recordFor } from './common.js';

export const PROVIDER = 'runpod';
export const HOST = 'api.runpod.ai';
/** The OpenAI-compatible route of an endpoint (vLLM workers): the openai watcher records it. */
export const OPENAI_ROUTE = /^\/v2\/([^/]+)\/openai(\/.*)?$/;
const PATH = /^\/v2\/([^/]+)\/(run|runsync|status|status-sync|stream|cancel)(?:\/([^/]+))?\/?$/;
const POLICY = ['executionTimeout', 'lowPriority', 'ttl'] as const;
const MAX_OPEN = 1000;
/** An ended job's status, and the error type of its finish (null: it worked). */
export const ENDED: Record<string, string | null> = { COMPLETED: null, FAILED: 'failed', TIMED_OUT: 'timed_out', CANCELLED: 'cancelled' };

const open = new Map<string, Rec>(); // job id → its start, while this process follows it
const ended = new Set<string>(); // jobs whose end this process recorded: asking again records nothing more

type Op = 'run' | 'runsync' | 'status' | 'status-sync' | 'stream' | 'cancel';

function route(ex: Exchange): [Op | null, string | null, string | null] {
  const m = PATH.exec(ex.path);
  if (!m) return [null, null, null];
  const op = m[2] as Op;
  const method = op === 'status' || op === 'status-sync' || op === 'stream' ? 'GET' : 'POST';
  const sends = op === 'run' || op === 'runsync';
  if (ex.method !== method || sends === !!m[3]) return [null, null, null];
  return [op, decodeURIComponent(m[1]), m[3] ? decodeURIComponent(m[3]) : null];
}

function endedNow(jobId: string): void {
  open.delete(jobId);
  ended.add(jobId);
  while (ended.size > MAX_OPEN) ended.delete(ended.values().next().value as string);
}

function units(body: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, unit] of [['delayTime', 'delay_seconds'], ['executionTime', 'execution_seconds']] as const) {
    const v = body?.[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[unit] = Math.round(v) / 1000;
  }
  return out;
}

/** A failed or timed-out job's message; none for one that worked or was cancelled. */
function message(body: any, status: unknown): string | null {
  const errorType = ENDED[String(status)];
  if (errorType === null || errorType === undefined || errorType === 'cancelled') return null;
  return errorMessage(body) ?? errorMessage(body?.output);
}

function settings(ex: Exchange): Record<string, unknown> {
  const policy = ex.requestJson()?.policy;
  const out: Record<string, unknown> = {};
  if (isObject(policy)) {
    for (const k of POLICY) if (['number', 'boolean', 'string'].includes(typeof policy[k])) out[k] = policy[k];
  }
  return out;
}

/** The whole call seen in one answer (or none): one "call" record. */
function completed(ex: Exchange, endpoint: string, jobId: string | null, errorType: string | null, u: Record<string, number> = {}, why: string | null = null, stopped = false): void {
  if (jobId) endedNow(jobId);
  const stop = stopped || errorType === 'cancelled';
  emit(
    recordFor(ex, {
      provider: PROVIDER,
      model: endpoint,
      requestId: jobId,
      status: stop ? 'cancelled' : errorType ? 'error' : 'ok',
      errorType,
      errorMessage: errorType && !stop ? why : null,
      units: u,
      settings: settings(ex),
      input: ex.requestJson()?.input,
      output: errorType ? undefined : output(ex.content),
    }),
  );
}

function output(content: unknown): unknown {
  return isObject(content) ? content.output : undefined;
}

/** A job seen ended: the finish of the one this process follows, or, for a job sent elsewhere, a finish of its own. Once. */
function endedSeen(ex: Exchange, endpoint: string, jobId: string | null, errorType: string | null, u: Record<string, number>, why: string | null): void {
  if (!jobId || ended.has(jobId)) return;
  const start = open.get(jobId);
  const msg = errorType && errorType !== 'cancelled' ? why : null;
  endedNow(jobId);
  if (start) {
    emit(finishOf(start, { requestId: jobId, status: errorType ? 'error' : 'ok', errorType, errorMessage: msg, units: u, output: errorType ? undefined : output(ex.content) }));
    return;
  }
  const ran = (u.delay_seconds ?? 0) + (u.execution_seconds ?? 0);
  emit(
    newRecord(
      {
        provider: PROVIDER,
        model: endpoint,
        phase: 'finish',
        requestId: jobId,
        status: errorType ? 'error' : 'ok',
        errorType,
        errorMessage: msg,
        // When it was sent, at the latest: RunPod's queue and run time before now. The start, where it was
        // recorded, is earlier and wins.
        startedAt: ran ? Math.round((Date.now() / 1000 - ran) * 1000) / 1000 : null,
        units: u,
        output: errorType ? undefined : output(ex.content),
      },
      ex.ctx,
    ),
  );
}

export const runpodWatcher: Watcher = {
  name: 'runpod',
  accepts(host, path) {
    return host === HOST && !OPENAI_ROUTE.test(path);
  },
  wantsBody(ex) {
    const [op, , jobId] = route(ex);
    if (op === 'run' || op === 'runsync') return true; // the job id is in it; a refused one says why
    return (op === 'status' || op === 'status-sync' || op === 'stream') && ex.ok && !!jobId && !ended.has(jobId);
  },
  seen(ex, body) {
    const [op, endpoint, jobId] = route(ex);
    if (!op || !endpoint) return;
    if (op === 'run' || op === 'runsync') {
      const answer = isObject(body) ? body : {};
      const id = typeof answer.id === 'string' && answer.id ? answer.id : null;
      if (!ex.ok) return completed(ex, endpoint, id, `http_${ex.status}`, {}, httpMessage(ex, body));
      const status = answer.status;
      if (typeof status === 'string' && status in ENDED) return completed(ex, endpoint, id, ENDED[status], units(answer), message(answer, status));
      if (!id) return completed(ex, endpoint, null, 'no_job_id');
      const start = recordFor(ex, { provider: PROVIDER, model: endpoint, phase: 'start', requestId: id, settings: settings(ex), input: ex.requestJson()?.input });
      emit(start);
      open.set(id, start);
      while (open.size > MAX_OPEN) open.delete(open.keys().next().value as string);
    } else if (op === 'cancel') {
      if (ex.ok) endedSeen(ex, endpoint, jobId, 'cancelled', {}, null);
    } else if (ex.ok && isObject(body)) {
      const status = body.status;
      if (typeof status === 'string' && status in ENDED) endedSeen(ex, endpoint, jobId, ENDED[status], units(body), message(body, status));
    }
  },
  failed(ex) {
    const [op, endpoint] = route(ex);
    if ((op !== 'run' && op !== 'runsync') || !endpoint) return;
    const f = failure(ex.error);
    completed(ex, endpoint, null, f.errorType, {}, f.errorMessage, f.status === 'cancelled');
  },
};

/**
 * Records the "finish" of a job whose result RunPod sent to a webhook. `body` is the webhook's JSON (the job's
 * status answer: id, status, error, delayTime, executionTime...). The endpoint isn't in it: pass `model` (the
 * endpoint id) when you know it, otherwise the server takes it from the start record. Call it inside the user's
 * context when the user is known. Returns whether a record was made. Never throws.
 */
export function webhook(body: unknown, options: { model?: string } = {}): boolean {
  try {
    if (!activeHere() || !isObject(body)) return false;
    const jobId = body.id;
    const status = body.status;
    if (typeof jobId !== 'string' || !jobId || typeof status !== 'string' || !(status in ENDED)) return false;
    const errorType = ENDED[status];
    const start = open.get(jobId);
    endedNow(jobId);
    const why = message(body, status);
    emit(
      start
        ? finishOf(start, { requestId: jobId, status: errorType ? 'error' : 'ok', errorType, errorMessage: why, units: units(body), output: errorType ? undefined : body.output })
        : newRecord({ provider: PROVIDER, model: options.model ?? null, phase: 'finish', requestId: jobId, status: errorType ? 'error' : 'ok', errorType, errorMessage: why, units: units(body), output: errorType ? undefined : body.output }),
    );
    return true;
  } catch (error) {
    log.warn('could not record a RunPod webhook', error);
    return false;
  }
}

/**
 * In a RunPod worker's handler: every tracked call made in fn gets the job being served as its parent.
 *
 *     handler: (job) => inferenceTracker.runpod.inside(job, () => work(job), { end: true })
 *
 * `job` is the job RunPod hands the handler ({ id, input }) or its id; without an id, fn runs as if inside()
 * weren't there. end: true also records the job's end when fn ends: a "finish" with the job id, the endpoint id
 * (RUNPOD_ENDPOINT_ID, which RunPod sets in its workers) and fn's time as execution_seconds; failed, with the
 * error's code and message, when fn throws. For jobs whose sender never asks how they ended. Returns what fn
 * returns.
 */
export function inside<T>(job: unknown, fn: () => T, options: { end?: boolean } = {}): T {
  const jobId = isObject(job) ? job.id : job;
  if (typeof jobId !== 'string' || !jobId) return fn();
  const startedAt = Date.now() / 1000;
  const clock = performance.now();
  const outer = current(); // the end record's who: the job isn't its own parent
  const done = (error: unknown, failed: boolean) => {
    if (options.end) workerEnd(jobId, startedAt, clock, error, failed, outer);
  };
  return context({ parentProvider: PROVIDER, parentRequestId: jobId }, () => {
    let result: T;
    try {
      result = fn();
    } catch (error) {
      done(error, true);
      throw error;
    }
    if (typeof (result as { then?: unknown } | null)?.then === 'function') {
      return (result as unknown as Promise<unknown>).then(
        (value) => {
          done(undefined, false);
          return value;
        },
        (error) => {
          done(error, true);
          throw error;
        },
      ) as T;
    }
    done(undefined, false);
    return result;
  });
}

function workerEnd(jobId: string, startedAt: number, clock: number, error: unknown, failed: boolean, ctx: Context): void {
  try {
    if (!activeHere(ctx.project)) return;
    const seconds = Math.round(performance.now() - clock) / 1000;
    const stopped = failed && cancelled(error);
    const errorType = !failed ? null : stopped ? 'cancelled' : errorName(error);
    emit(
      newRecord({
        provider: PROVIDER,
        model: process.env.RUNPOD_ENDPOINT_ID || null,
        phase: 'finish',
        requestId: jobId,
        status: errorType ? 'error' : 'ok',
        errorType,
        errorMessage: failed && !stopped ? errorMessage(error) : null,
        startedAt: Math.round(startedAt * 1000) / 1000, // when the worker took the job; the sender's start is earlier
        durationS: seconds,
        units: { execution_seconds: seconds },
      }, ctx),
    );
  } catch (e) {
    log.warn("could not record a RunPod job's end", e);
  }
}
