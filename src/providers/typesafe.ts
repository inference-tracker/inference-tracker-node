// TypeSafe's API (api.typesafe.ai), whatever sends the request (@typesafe-ai/sdk, fetch): one "call" record per
// POST /v1/systemone, with the model and the tokens the answer reports, and the x-typesafe-request-id header. A
// failed call carries the error's message.

import { get, put, type Watcher } from '../http/exchange.js';
import { emit, failure, firstCode, httpMessage, recordFor, text } from './common.js';

export const PROVIDER = 'typesafe';
const CALLS = /^\/v\d+\/systemone$/;

export const typesafeWatcher: Watcher = {
  name: 'typesafe',
  accepts(host) {
    return host === 'api.typesafe.ai';
  },
  wantsBody(ex) {
    return ex.method === 'POST' && CALLS.test(ex.path);
  },
  seen(ex, body) {
    if (ex.method !== 'POST' || !CALLS.test(ex.path)) return;
    const requested = text(get(ex.requestJson(), 'model'));
    const answered = ex.ok ? text(get(body, 'model')) : undefined;
    const units: Record<string, number> = {};
    if (ex.ok) {
      put(units, 'input_tokens', get(body, 'usage', 'input_tokens'));
      put(units, 'output_tokens', get(body, 'usage', 'output_tokens'));
    }
    const settings: Record<string, unknown> = {};
    if (answered && requested && answered !== requested) settings.requested_model = requested;
    emit(
      recordFor(ex, {
        provider: PROVIDER,
        model: answered ?? requested ?? null,
        requestId: ex.header('x-typesafe-request-id') ?? null,
        status: ex.ok ? 'ok' : 'error',
        errorType: ex.ok ? null : firstCode(get(body, 'error', 'code'), get(body, 'error', 'type'), get(body, 'code')) ?? `http_${ex.status}`,
        errorMessage: httpMessage(ex, body),
        units,
        settings,
      }),
    );
  },
  failed(ex) {
    if (ex.method !== 'POST' || !CALLS.test(ex.path)) return;
    const f = failure(ex.error);
    emit(recordFor(ex, { provider: PROVIDER, model: text(get(ex.requestJson(), 'model')) ?? null, status: f.status, errorType: f.errorType, errorMessage: f.errorMessage }));
  },
};
