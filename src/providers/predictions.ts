// eachlabs (api.eachlabs.ai) and Pruna (api.pruna.ai), whatever sends the request (fetch, axios): a prediction is
// submitted, then its status polled until it ends. The same records as the Python library's eachlabs and pruna
// modules.
//
// eachlabs (docs.eachlabs.ai): POST /v1/prediction, { model, version, input }, answered { status: "success",
// predictionID } ("success" means created); GET /v1/prediction/<id> until success, error or cancelled. The ended
// prediction's metrics carry its cost (metrics.cost, list price with any rebate off) and, on metered models, the
// billed seconds and output size: kept on the finish as cost_usd, billed_seconds, predict_seconds, output_gb. The
// model is the body's model, its version goes in the settings.
//
// Pruna: POST /v1/predictions, the model in the Model header and { input }, answered with the prediction's id; GET
// /v1/predictions/status/<id> until succeeded, failed or canceled. With the Try-Sync header Pruna may answer with
// the finished result, which carries no id: one "call" record. A refused submit keeps Pruna's code
// (VALIDATION_ERROR...) and the request id its error carries. Pruna reports no usage.
//
// For both: a "start" with the prediction id, and the status answer that says it ended is the "finish" (ok, or
// "error"/"failed" with the provider's message, or "cancelled"); the status may be polled from anywhere in this
// process. A refused submit is one "call" record with the code and its message; one without an answer, one "call"
// record with the error's code ("cancelled" when the app stopped waiting). A poll without an answer, or with an
// error answer, changes nothing: the prediction may still be running. Settings that change the price are copied
// from the input by name, and reference media are counted (input_images, input_videos, input_audios), never copied.
// Predictions answered to a webhook aren't seen finishing. Other paths (downloads, uploads) pass through unseen.

import { get, isObject, type Exchange, type Watcher } from '../http/exchange.js';
import { asCode, errorMessage, type Rec } from '../record.js';
import { emit, failure, finishOf, httpMessage, recordFor } from './common.js';

const MAX_OPEN = 1000;

interface Spec {
  name: string;
  host: string;
  submit: RegExp;
  status: RegExp;
  settings: readonly string[];
  media: Record<string, readonly string[]>;
  /** Status → error type of the finish (null: it worked). */
  ended: Record<string, string | null>;
  model(ex: Exchange, body: any): string | null;
  extraSettings?(body: any): Record<string, unknown>;
  /** The submit's answer: the id to follow, or the ended status of a finished result, or a refusal's code and id. */
  answered(ex: Exchange, answer: Record<string, any>): { id?: string | null; ended?: string; errorType?: string; noId?: boolean };
  finishUnits?(answer: any): Record<string, number>;
}

function count(value: unknown): number {
  if (typeof value === 'string') return value ? 1 : 0;
  if (Array.isArray(value)) return value.filter(Boolean).length;
  return 0;
}

/** What came back, without the input the answer repeats. */
function result(content: unknown): unknown {
  if (!isObject(content)) return content;
  const { input: _input, status: _status, message: _message, logs: _logs, ...rest } = content;
  return 'output' in rest ? rest.output : rest;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function watcher(spec: Spec): Watcher {
  const open = new Map<string, { start: Rec; units: Record<string, number> }>();

  function route(ex: Exchange): ['submit' | 'status' | null, string | null] {
    if (ex.method === 'POST' && spec.submit.test(ex.path)) return ['submit', null];
    const m = spec.status.exec(ex.path);
    if (ex.method === 'GET' && m) return ['status', decodeURIComponent(m[1])];
    return [null, null];
  }

  function started(ex: Exchange): { model: string | null; settings: Record<string, unknown>; units: Record<string, number>; input: unknown } {
    const body = ex.requestJson();
    const input = isObject(body) && isObject(body.input) ? body.input : {};
    const settings: Record<string, unknown> = {};
    for (const k of spec.settings) if (input[k] !== undefined && input[k] !== null) settings[k] = input[k];
    Object.assign(settings, spec.extraSettings?.(body) ?? {});
    const units: Record<string, number> = {};
    for (const [unit, keys] of Object.entries(spec.media)) {
      const n = keys.reduce((sum, k) => sum + count(input[k]), 0);
      if (n) units[unit] = n;
    }
    return { model: spec.model(ex, body), settings, units, input };
  }

  /** The whole call seen here: one "call" record. */
  function call(ex: Exchange, requestId: string | null, status: 'ok' | 'error' | 'cancelled', errorType: string | null, message: string | null): void {
    const s = started(ex);
    emit(recordFor(ex, { provider: spec.name, model: s.model, requestId, status, errorType, errorMessage: status === 'error' && errorType !== 'cancelled' ? message : null, units: s.units, settings: s.settings, input: s.input, output: status === 'ok' ? result(ex.content) : undefined }));
  }

  return {
    name: spec.name,
    accepts(host) {
      return host === spec.host;
    },
    wantsBody(ex) {
      const [kind, id] = route(ex);
      if (kind === 'submit') return true; // the id is in it, or why it was refused
      return kind === 'status' && ex.ok && !!id && open.has(id);
    },
    seen(ex, body) {
      const [kind, id] = route(ex);
      if (kind === 'submit') {
        const answer = isObject(body) ? body : {};
        const a = spec.answered(ex, answer);
        if (a.errorType) return call(ex, a.id ?? null, 'error', a.errorType, httpMessage(ex, body));
        if (a.ended !== undefined) {
          const errorType = spec.ended[a.ended];
          const message = errorType && errorType !== 'cancelled' ? errorMessage(answer) : null;
          return call(ex, a.id ?? null, errorType ? 'error' : 'ok', errorType, message);
        }
        if (!a.id) {
          if (a.noId) call(ex, null, 'error', 'no_prediction_id', null);
          return;
        }
        const s = started(ex);
        const start = recordFor(ex, { provider: spec.name, model: s.model, phase: 'start', requestId: a.id, settings: s.settings, input: s.input });
        emit(start);
        open.set(a.id, { start, units: s.units });
        while (open.size > MAX_OPEN) open.delete(open.keys().next().value as string);
      } else if (kind === 'status' && id && ex.ok && isObject(body)) {
        const followed = open.get(id);
        const raw = body.status;
        const status = typeof raw === 'string' ? raw.toLowerCase() : raw;
        if (!followed || typeof status !== 'string' || !(status in spec.ended)) return;
        open.delete(id);
        const errorType = spec.ended[status];
        emit(
          finishOf(followed.start, {
            requestId: id,
            status: errorType ? 'error' : 'ok',
            errorType,
            errorMessage: errorType && errorType !== 'cancelled' ? errorMessage(body) : null,
            units: { ...followed.units, ...(spec.finishUnits?.(body) ?? {}) },
            output: errorType ? undefined : result(ex.content),
          }),
        );
      }
    },
    failed(ex) {
      const [kind] = route(ex);
      if (kind !== 'submit') return;
      const f = failure(ex.error);
      call(ex, null, f.status, f.errorType, f.errorMessage);
    },
  };
}

// --- eachlabs ---------------------------------------------------------------------------------------------

const EACHLABS_METRICS = { cost: 'cost_usd', billed_seconds: 'billed_seconds', predict_time: 'predict_seconds', output_gb: 'output_gb' } as const;

export const eachlabsWatcher = watcher({
  name: 'eachlabs',
  host: 'api.eachlabs.ai',
  submit: /^\/v\d+\/prediction\/?$/,
  status: /^\/v\d+\/prediction\/([^/]+)\/?$/,
  settings: ['duration', 'resolution', 'target_resolution', 'upscale_factor', 'mode', 'draft', 'fps', 'target_fps', 'aspect_ratio', 'num_frames', 'num_outputs', 'num_images', 'width', 'height', 'size', 'image_size', 'quality', 'go_fast', 'turbo'],
  media: {
    input_images: ['image', 'images', 'image_url', 'image_urls', 'first_frame_image', 'last_frame_image'],
    input_videos: ['video', 'videos', 'video_url'],
    input_audios: ['audio', 'audio_url'],
  },
  ended: { success: null, succeeded: null, completed: null, error: 'error', failed: 'error', cancelled: 'cancelled', canceled: 'cancelled' },
  model: (_ex, body) => str(get(body, 'model')),
  extraSettings: (body) => (str(get(body, 'version')) ? { version: get(body, 'version') } : {}),
  answered: (ex, answer) => {
    if (!ex.ok) return { errorType: `http_${ex.status}` };
    return { id: str(answer.predictionID) ?? str(answer.id), noId: true };
  },
  finishUnits: (answer) => {
    const out: Record<string, number> = {};
    const m = get(answer, 'metrics');
    if (isObject(m)) {
      for (const [key, unit] of Object.entries(EACHLABS_METRICS)) if (typeof m[key] === 'number' && Number.isFinite(m[key])) out[unit] = m[key];
    }
    return out;
  },
});

// --- Pruna ------------------------------------------------------------------------------------------------

const PRUNA_ENDED: Record<string, string | null> = { succeeded: null, failed: 'failed', canceled: 'cancelled' };

export const prunaWatcher = watcher({
  name: 'pruna',
  host: 'api.pruna.ai',
  submit: /^\/v\d+\/predictions\/?$/,
  status: /^\/v\d+\/predictions\/status\/([^/]+)\/?$/,
  settings: ['duration', 'resolution', 'mode', 'draft', 'fps', 'aspect_ratio', 'num_frames', 'num_outputs', 'width', 'height', 'size', 'image_size', 'go_fast', 'turbo'],
  media: { input_images: ['image', 'images', 'first_frame_image', 'last_frame_image'], input_videos: ['video'], input_audios: ['audio'] },
  ended: PRUNA_ENDED,
  model: (ex) => str(ex.requestHeader('model')),
  answered: (ex, answer) => {
    if (!ex.ok) return { errorType: asCode(get(answer, 'error', 'code')) ?? `http_${ex.status}`, id: str(answer.request_id) };
    const id = str(answer.id);
    const status = answer.status;
    if (typeof status === 'string' && status in PRUNA_ENDED) return { ended: status, id }; // Try-Sync: the finished result
    return { id };
  },
});
