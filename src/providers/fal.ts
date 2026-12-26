// fal, read from the requests and answers whatever sends them (@fal-ai/client, the Vercel AI SDK's fal provider,
// fetch), the same records as the Python library's fal.track_http():
//
// - POST https://queue.fal.run/<endpoint>: a "start" record with the request id from the answer (not kept open
//   when the address has ?fal_webhook=...: fal.webhook() records that finish).
// - GET .../requests/<id>: the "finish" of a request submitted here, ok or with fal's error code, with the inference
//   time from a completed status seen before it and fal's x-fal-billable-units header when the answer has it. An
//   error answer that doesn't say what failed (no fal code, not a 5xx: the request may still be running) leaves
//   the request open. Submitted with the workflow envelope header, the result's steps are recorded too.
// - PUT .../requests/<id>/cancel, accepted: the finish, "cancelled".
// - POST https://fal.run/<endpoint>: one "call" record with the request id from the x-fal-request-id header.
//
// A failed call, webhook or workflow step carries the error's message as fal wrote it.
//
// Uploads, status streams and other hosts pass through unseen. Settings: of the input, only the names in SETTINGS
// (the ones that change the price) are copied; never the whole input, so prompts and media URLs stay out (unless the
// app asks for content, see content.ts).

import { get, headerNumber, isObject, type Exchange, type Watcher } from '../http/exchange.js';
import { activeHere } from '../client.js';
import { keepsContent } from '../content.js';
import { current, withoutRequestsRun } from '../context.js';
import * as log from '../log.js';
import { asCode, errorMessage, newRecord, type Rec, type RecordInput } from '../record.js';
import { emit, failure, finishOf, httpMessage, pick, recordFor } from './common.js';

export const PROVIDER = 'fal';
export const REQUEST_ID_HEADER = 'x-fal-request-id';
export const WORKFLOW_ENVELOPE_HEADER = 'X-Fal-Workflow-Envelope';
const ERROR_TYPE_HEADER = 'x-fal-error-type';
const BILLABLE_UNITS_HEADER = 'x-fal-billable-units';
const QUEUE_HOSTS = new Set(['queue.fal.run', 'queue.falrun.com']);
const RUN_HOSTS = new Set(['fal.run', 'falrun.com']);
const REQUEST_PATH = /^\/(.+?)\/requests\/([^/]+)(\/.*)?$/;
const MAX_OPEN = 1000;

export const SETTINGS = ['resolution', 'aspect_ratio', 'duration', 'num_images', 'image_size', 'num_frames', 'generate_audio', 'enable_audio', 'quality'] as const;

interface Call {
  start: Rec;
  units: Record<string, number>;
  envelope: boolean;
}

const open = new Map<string, Call>();

function keep(call: Call): void {
  const id = call.start.requestId;
  if (!id) return;
  open.set(id, call);
  while (open.size > MAX_OPEN) open.delete(open.keys().next().value as string);
}

type Kind = 'submit' | 'run' | 'status' | 'result' | 'cancel' | null;

function route(ex: Exchange): [Kind, string | null, string] {
  if (RUN_HOSTS.has(ex.host)) return [ex.method === 'POST' ? 'run' : null, null, ex.path.replace(/^\/+|\/+$/g, '')];
  const m = REQUEST_PATH.exec(ex.path);
  if (!m) return [ex.method === 'POST' ? 'submit' : null, null, ex.path.replace(/^\/+|\/+$/g, '')];
  const rest = (m[3] ?? '').replace(/\/+$/, '');
  const kinds: Record<string, Kind> = { 'GET ': 'result', 'GET /status': 'status', 'PUT /cancel': 'cancel' };
  return [kinds[`${ex.method} ${rest}`] ?? null, m[2], m[1]];
}

function asksEnvelope(ex: Exchange): boolean {
  return String(ex.requestHeader(WORKFLOW_ENVELOPE_HEADER) ?? '').toLowerCase() === 'true';
}

/** False for a 5xx that fal's gateway sent (no request id): the request never reached the app. */
function fromFal(ex: Exchange): boolean {
  return ex.status < 500 || ex.header(REQUEST_ID_HEADER) !== undefined;
}

/** The first entry of the first `detail` list found in `data`, looking only through objects. */
function firstDetail(data: unknown, depth = 0): Record<string, any> | null {
  if (!isObject(data) || depth > 20) return null;
  const details = data.detail;
  if (Array.isArray(details) && isObject(details[0])) return details[0];
  for (const v of Object.values(data)) {
    const found = firstDetail(v, depth + 1);
    if (found) return found;
  }
  return null;
}

function detailCode(data: unknown): string | null {
  const first = firstDetail(data);
  return first ? asCode(first.error_code) ?? asCode(first.type) : null;
}

/** A webhook's failure in words: the payload's own message or detail, else the body's `error` ("Invalid status code: 422"). */
function webhookMessage(body: Record<string, any>): string | null {
  const first = firstDetail(body.payload);
  return errorMessage(body.payload) ?? (first ? errorMessage({ detail: [first] }) : null) ?? errorMessage(body.error);
}

function httpErrorType(ex: Exchange, body: unknown): string | null {
  return asCode(ex.header(ERROR_TYPE_HEADER)) ?? (isObject(body) ? asCode(body.error_type) ?? detailCode(body) : null);
}

function startRecord(ex: Exchange, model: string, phase: 'start' | 'call'): Rec {
  return recordFor(ex, { provider: PROVIDER, model, phase, settings: pick(ex.requestJson(), SETTINGS) });
}

function billable(ex: Exchange, units: Record<string, number>): void {
  const n = headerNumber(ex, BILLABLE_UNITS_HEADER);
  if (n !== undefined) units.billable_units = n;
}

function finish(call: Call, errorType: string | null, result?: unknown, message: string | null = null, output?: unknown): void {
  const id = call.start.requestId;
  if (id) open.delete(id);
  const why = errorType && errorType !== 'cancelled' ? message : null;
  emit(finishOf(call.start, { requestId: id, status: errorType ? 'error' : 'ok', errorType, errorMessage: why, units: { ...call.units }, output }));
  if (result !== undefined) safeSteps(result, id, call.start, call.start.project);
}

export const falWatcher: Watcher = {
  name: 'fal',
  accepts(host) {
    return QUEUE_HOSTS.has(host) || RUN_HOSTS.has(host);
  },
  wantsBody(ex) {
    const [kind, id] = route(ex);
    if (kind === 'submit') return true;
    if (kind === 'run') return !ex.ok || asksEnvelope(ex) || keepsContent();
    const call = id ? open.get(id) : undefined;
    if (kind === 'status') return !!call && ex.ok;
    if (kind === 'result') return !!call && (!ex.ok || call.envelope || keepsContent());
    return false;
  },
  seen(ex, body) {
    const [kind, id, model] = route(ex);
    if (kind === 'submit') {
      if (!ex.ok) {
        if (!fromFal(ex)) return;
        const r = startRecord(ex, model, 'call');
        r.requestId = ex.header(REQUEST_ID_HEADER) ?? null;
        r.status = 'error';
        r.errorType = httpErrorType(ex, body) ?? `http_${ex.status}`;
        r.errorMessage = httpMessage(ex, body);
        emit(r);
        return;
      }
      // From the answer; or, when the answer couldn't be read where the request was seen, from fal's header.
      const requestId = get(body, 'request_id') ?? ex.header(REQUEST_ID_HEADER);
      if (typeof requestId !== 'string' || !requestId) return;
      const start = startRecord(ex, model, 'start');
      start.requestId = requestId;
      emit(start);
      if (!ex.query.has('fal_webhook')) keep({ start, units: {}, envelope: asksEnvelope(ex) });
    } else if (kind === 'run') {
      if (!ex.ok && !fromFal(ex)) return;
      const r = startRecord(ex, model, 'call');
      r.requestId = ex.header(REQUEST_ID_HEADER) ?? null;
      r.status = ex.ok ? 'ok' : 'error';
      r.errorType = ex.ok ? null : httpErrorType(ex, body) ?? `http_${ex.status}`;
      r.errorMessage = httpMessage(ex, body);
      billable(ex, r.units);
      emit(r);
      if (ex.ok && asksEnvelope(ex) && r.requestId) safeSteps(body, r.requestId, r, r.project);
    } else if (kind === 'status') {
      const call = id ? open.get(id) : undefined;
      if (call && get(body, 'status') === 'COMPLETED') {
        const seconds = get(body, 'metrics', 'inference_time');
        if (typeof seconds === 'number' && Number.isFinite(seconds)) call.units.inference_seconds = seconds;
      }
    } else if (kind === 'result') {
      const call = id ? open.get(id) : undefined;
      if (!call) return; // not submitted here (or already finished)
      let errorType = ex.ok ? null : httpErrorType(ex, body);
      if (!ex.ok && errorType === null) {
        if (ex.status < 500) return; // doesn't say the request failed: it may still be running
        errorType = `http_${ex.status}`;
      }
      billable(ex, call.units);
      finish(call, errorType, ex.ok && call.envelope ? body : undefined, httpMessage(ex, body), ex.content);
    } else if (kind === 'cancel' && ex.ok) {
      const call = id ? open.get(id) : undefined;
      if (call) finish(call, 'cancelled');
    }
  },
  failed(ex) {
    const [kind, , model] = route(ex);
    if (kind !== 'submit' && kind !== 'run') return; // a status or result poll without an answer changes nothing
    const r = startRecord(ex, model, 'call');
    const f = failure(ex.error);
    r.status = f.status;
    r.errorType = f.errorType;
    r.errorMessage = f.errorMessage;
    emit(r);
  },
};

// --- webhooks and workflow steps -------------------------------------------------------------------------

/**
 * Records the "finish" of a call whose result fal sent to a webhook. `body` is the webhook's JSON body
 * (request_id, status "OK" or "ERROR", payload...). Pass `model` when you know it; otherwise the server takes it
 * from the start record. A workflow run's steps get records too. Call it inside the user's context when the user
 * is known. Returns whether a record was made. Never throws.
 */
export function webhook(body: unknown, options: { model?: string } = {}): boolean {
  try {
    if (!activeHere()) return false;
    const requestId = isObject(body) ? body.request_id : undefined;
    if (typeof requestId !== 'string' || !requestId) return false;
    const ok = (body as any).status === 'OK';
    const errorType = ok ? null : detailCode((body as any).payload) ?? 'error';
    const message = ok ? null : webhookMessage(body as Record<string, any>);
    const output = ok ? (body as any).payload : undefined;
    const call = open.get(requestId);
    if (call) open.delete(requestId);
    const r = call
      ? finishOf(call.start, { requestId, status: ok ? 'ok' : 'error', errorType, errorMessage: message, units: { ...call.units }, output })
      : newRecord({ provider: PROVIDER, model: options.model ?? null, phase: 'finish', requestId, status: ok ? 'ok' : 'error', errorType, errorMessage: message, output });
    emit(r);
    const c = withoutRequestsRun(current());
    safeSteps((body as any).payload, requestId, { userId: r.userId ?? c.userId, customerId: r.customerId ?? c.customerId, groupId: r.groupId ?? c.groupId, runId: r.runId ?? c.runId, feature: r.feature ?? c.feature, properties: r.properties ?? c.properties, callName: r.callName ?? c.callName }, r.project, errorType, message);
    return true;
  } catch (error) {
    log.warn('could not record a fal webhook', error);
    return false;
  }
}

type Who = Pick<RecordInput, 'userId' | 'customerId' | 'groupId' | 'runId' | 'feature' | 'properties' | 'callName'>;

function safeSteps(result: unknown, runId: unknown, who: Who, project: string | undefined, errorType: string | null = null, message: string | null = null): void {
  try {
    steps(result, runId, who, project, errorType, message);
  } catch (error) {
    log.warn('could not record the steps of a fal workflow', error);
  }
}

/**
 * One "call" record for each step in a workflow result's `nodes`, with the run as parent. errorType (and its
 * message) is given for a failed run: it goes on the step named by node_id.
 */
function steps(result: unknown, runId: unknown, who: Who, project: string | undefined, errorType: string | null, message: string | null): void {
  if (!isObject(result) || typeof runId !== 'string' || !runId) return;
  const nodes = result.nodes;
  if (!isObject(nodes)) return;
  if (errorType === null && !('output' in result)) return; // a successful run's result has both
  const failedNode = errorType ? result.node_id : undefined;
  for (const [key, node] of Object.entries(nodes)) {
    if (!isObject(node)) continue;
    const fallback = node.fallback;
    // The step's first model failed and another one did the step: the reason is the error type when it's a code;
    // a sentence goes in the error message.
    if (isObject(fallback)) step(fallback.failed_endpoint, fallback.failed_request_id, runId, asCode(fallback.reason) ?? 'fallback', who, project, errorMessage(fallback.reason));
    const here = key === failedNode;
    step(node.endpoint, node.request_id, runId, here ? errorType : null, who, project, here ? message : null);
  }
}

function step(endpoint: unknown, requestId: unknown, runId: string, errorType: string | null, who: Who, project: string | undefined, message: string | null = null): void {
  if (typeof requestId !== 'string' || !requestId) return;
  emit(
    newRecord(
      {
        provider: PROVIDER,
        model: typeof endpoint === 'string' ? endpoint : null,
        requestId,
        status: errorType ? 'error' : 'ok',
        errorType,
        errorMessage: errorType ? message : null,
        parentProvider: PROVIDER,
        parentRequestId: runId,
        userId: who.userId ?? null,
        customerId: who.customerId ?? null,
        groupId: who.groupId ?? null,
        runId: who.runId ?? null,
        feature: who.feature ?? null,
        properties: who.properties ?? null,
        callName: who.callName ?? null,
        code: null,
      },
      { project },
    ),
  );
}
