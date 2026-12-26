// What every provider's watcher does the same way.

import { send } from '../client.js';
import { keepsContent } from '../content.js';
import { REQUEST } from '../context.js';
import { isObject, type Exchange } from '../http/exchange.js';
import { asCode, cancelled, errorMessage, errorName, newRecord, type Rec, type RecordInput } from '../record.js';

/** A record for a call seen over HTTP: who it was for, the app's functions and the timing come from the exchange. */
export function recordFor(ex: Exchange, input: RecordInput): Rec {
  const finish = input.phase === 'finish';
  if (keepsContent()) input = { ...(finish ? {} : { input: asked(ex) }), ...(input.phase === 'start' || input.status === 'error' ? {} : { output: ex.content }), ...input };
  return newRecord(
    { startedAt: finish ? undefined : ex.startedAt, durationS: ex.durationS, ...input },
    ex.ctx,
    finish ? null : ex.code,
  );
}

/** What a request asked for: its body, without the model and what only says how to answer. */
function asked(ex: Exchange): unknown {
  const body = ex.requestJson();
  if (!isObject(body)) return body;
  const { model: _model, stream: _stream, stream_options: _options, ...rest } = body;
  return rest;
}

/**
 * The "finish" of a call whose "start" this process recorded: the same provider, model, who and project as the
 * start, and the time since it.
 */
export function finishOf(start: Rec, input: Omit<RecordInput, 'provider'>): Rec {
  const durationS = start.startedAt ? Math.round((Date.now() / 1000 - start.startedAt) * 1000) / 1000 : undefined;
  return newRecord(
    {
      provider: start.provider,
      model: start.model,
      phase: 'finish',
      durationS,
      userId: start.userId,
      customerId: start.customerId,
      groupId: start.groupId,
      runId: start.runId,
      feature: start.feature,
      properties: start.properties,
      parentProvider: start.parentProvider,
      parentRequestId: start.parentRequestId,
      callName: start.callName,
      ...input,
    },
    { project: start.project, [REQUEST]: start.request },
    null,
  );
}

export function emit(rec: Rec): void {
  send(rec);
}

/**
 * Status, error type and message for a request that got no answer. The app stopping its wait ("cancelled") isn't
 * the call failing: no message then.
 */
export function failure(error: unknown): { status: 'cancelled' | 'error'; errorType: string; errorMessage: string | null } {
  const stopped = cancelled(error);
  return { status: stopped ? 'cancelled' : 'error', errorType: errorName(error), errorMessage: stopped ? null : errorMessage(error) };
}

/**
 * Why a request failed, in words: from the error when it got no answer, else from the answer's body (when the
 * watcher read it) or its text. Null for an answer that worked or says nothing.
 */
export function httpMessage(ex: Exchange, body: unknown): string | null {
  if (ex.error !== undefined) return cancelled(ex.error) ? null : errorMessage(ex.error);
  if (ex.ok) return null;
  return errorMessage(body) ?? errorMessage(ex.text);
}

/** The first of these that looks like a code. */
export function firstCode(...values: unknown[]): string | null {
  for (const v of values) {
    const c = asCode(v);
    if (c) return c;
  }
  return null;
}

/** The part of an API key a provider's own key list shows: its first 8 and last 4 characters. Never the key. */
export function keyHint(key: unknown): string | undefined {
  if (typeof key !== 'string') return undefined;
  let k = key.trim();
  if (k.toLowerCase().startsWith('bearer ')) k = k.slice(7).trim();
  return k.length >= 32 ? `${k.slice(0, 8)}…${k.slice(-4)}` : undefined;
}

/** Settings copied by name from a request body, when given. */
export function pick(body: any, names: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!body || typeof body !== 'object') return out;
  for (const name of names) {
    const v = body[name];
    if (v !== undefined && v !== null) out[name] = v;
  }
  return out;
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
