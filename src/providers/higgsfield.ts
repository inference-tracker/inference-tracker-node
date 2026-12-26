// Higgsfield's REST API (api.higgsfield.ai), whatever sends the request: a request is submitted with
// POST /<model id> and its status polled at /requests/<id>/status until it ends.
//
// - The submit: a "start" record with Higgsfield's request id (one "call" record with the error when it's refused).
// - The status answer that says it ended (completed, failed, nsfw, canceled): the "finish", ok or with that status
//   as the error type.
//
// A refused submit, or a request that ended failed, carries Higgsfield's message when its answer has one.
//
// Higgsfield reports no usage, so the record keeps what the price depends on: the settings sent (resolution,
// duration...), never the input itself.

import { answered } from '../content.js';
import { get, type Exchange, type Watcher } from '../http/exchange.js';
import { asCode, errorMessage, type Rec } from '../record.js';
import { emit, failure, finishOf, firstCode, httpMessage, pick, recordFor } from './common.js';

export const PROVIDER = 'higgsfield';
const HOSTS = new Set(['api.higgsfield.ai', 'platform.higgsfield.ai']);
const STATUS = /^\/requests\/([^/]+)\/status$/;
const CANCEL = /^\/requests\/([^/]+)\/cancel$/;
const ENDED = new Set(['completed', 'failed', 'nsfw', 'canceled', 'cancelled']);
const MAX_OPEN = 1000;
const SETTINGS = ['resolution', 'aspect_ratio', 'duration', 'quality', 'num_images', 'enhance_prompt', 'seed_count'] as const;

const open = new Map<string, Rec>();

function kind(ex: Exchange): ['submit' | 'status' | 'cancel' | null, string | null] {
  const status = STATUS.exec(ex.path);
  if (status) return [ex.method === 'GET' ? 'status' : null, status[1]];
  const cancel = CANCEL.exec(ex.path);
  if (cancel) return [ex.method === 'POST' || ex.method === 'PUT' ? 'cancel' : null, cancel[1]];
  if (ex.method === 'POST' && ex.path.split('/').filter(Boolean).length >= 1 && !ex.path.startsWith('/requests/')) return ['submit', null];
  return [null, null];
}

function end(start: Rec, status: string, answer?: unknown): void {
  open.delete(start.requestId!);
  const ok = status === 'completed';
  const message = ok || status.startsWith('cancel') ? null : errorMessage(answer);
  emit(finishOf(start, { requestId: start.requestId, status: ok ? 'ok' : 'error', errorType: ok ? null : asCode(status) ?? 'error', errorMessage: message, output: ok ? answered(answer) : undefined }));
}

export const higgsfieldWatcher: Watcher = {
  name: 'higgsfield',
  accepts(host) {
    return HOSTS.has(host);
  },
  wantsBody(ex) {
    const [k, id] = kind(ex);
    return k === 'submit' || (k === 'status' && !!id && open.has(id));
  },
  seen(ex, body) {
    const [k, id] = kind(ex);
    const model = ex.path.replace(/^\/+|\/+$/g, '');
    if (k === 'submit') {
      const settings = pick(ex.requestJson(), SETTINGS);
      const requestId = get(body, 'request_id');
      if (!ex.ok || typeof requestId !== 'string') {
        const errorType = firstCode(get(body, 'error_code'), get(body, 'code')) ?? `http_${ex.status}`;
        emit(recordFor(ex, { provider: PROVIDER, model, status: 'error', errorType, errorMessage: httpMessage(ex, body), settings }));
        return;
      }
      const start = recordFor(ex, { provider: PROVIDER, model, phase: 'start', requestId, settings });
      emit(start);
      const status = get(body, 'status');
      if (typeof status === 'string' && ENDED.has(status)) end(start, status, body);
      else {
        open.set(requestId, start);
        while (open.size > MAX_OPEN) open.delete(open.keys().next().value as string);
      }
    } else if (k === 'status' && id) {
      const start = open.get(id);
      const status = get(body, 'status');
      if (start && ex.ok && typeof status === 'string' && ENDED.has(status)) end(start, status, body);
    } else if (k === 'cancel' && id && ex.ok) {
      const start = open.get(id);
      if (start) end(start, 'canceled');
    }
  },
  failed(ex) {
    const [k] = kind(ex);
    if (k !== 'submit') return;
    const f = failure(ex.error);
    emit(recordFor(ex, { provider: PROVIDER, model: ex.path.replace(/^\/+|\/+$/g, ''), status: f.status, errorType: f.errorType, errorMessage: f.errorMessage, settings: pick(ex.requestJson(), SETTINGS) }));
  },
};
