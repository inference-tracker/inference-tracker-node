// One record per inference call: who it was for, what was called, and what it used.
//
// Doesn't take the call's whole input or output (prompts, images, URLs) unless the app asks for it with
// init(dsn, { content: true }), only what says who, what and how much; a failed call's error message is kept as the
// provider wrote it, and may quote what was sent. Cost is not here
// either: it comes from the provider's bill, matched by request id or split by the usage in `units`.
//
// A failed call carries its error twice: errorType, a code ("ECONNRESET", "http_400"), and errorMessage, the
// error's text cut to 2,000 characters, so the product can show why it failed.
//
// A call can be recorded in two parts when its result arrives somewhere else (fal's queue with a webhook, Veo's
// long-running operations): a "start" record when it is sent and a "finish" record when the result comes back.
// The server joins them on provider + request id. A call seen from start to end in one place is one "call" record.
//
// The wire format is the Python library's, field for field: fields that OpenTelemetry's GenAI conventions name
// use those names.

import { randomUUID } from 'node:crypto';
import * as code from './code.js';
import { keep, keepsContent } from './content.js';
import { cleanProperties, current, REQUEST, withoutRequestsRun, type Context } from './context.js';

export type Phase = 'call' | 'start' | 'finish';
// "cancelled": the app stopped waiting (aborted, or timed out waiting) before the answer came, on a call recorded
// as one "call" record. The provider may still have run it, and billed it.
export type Status = 'ok' | 'error' | 'cancelled';

export interface RecordInput {
  /** "openai", "azure.ai.openai", "gcp.vertex_ai", "aws.bedrock", "anthropic", "fal"... */
  provider: string;
  /** The model or endpoint. Null only on a "finish" made where it isn't known: the start has it. */
  model?: string | null;
  phase?: Phase;
  /** The provider's id for this call: how the bill is matched. */
  requestId?: string | null;
  /** Leave out on a "start". */
  status?: Status | null;
  /** The error's class name or the provider's code: always a code. */
  errorType?: string | null;
  /** What the error said (see errorMessage()), cut to 2,000 characters. Only on a failed call. */
  errorMessage?: string | null;
  /** Unix seconds. */
  startedAt?: number | null;
  durationS?: number | null;
  /** Usage as the provider reports it: input_tokens, output_tokens, images, video_seconds... Numbers only. */
  units?: Record<string, number>;
  /** Settings that change the price, copied by name. Never the call's whole input. */
  settings?: Record<string, unknown>;
  /** Retries the app marks itself: the same callId on every attempt, attempt 1, 2, 3... */
  callId?: string | null;
  attempt?: number | null;
  userId?: string | null;
  /** Who pays, when that isn't the user: a company with many users. */
  customerId?: string | null;
  /** The longer job or conversation the run is part of. */
  groupId?: string | null;
  /** One use of a feature. */
  runId?: string | null;
  /** @deprecated Use runId. Read only when there's no runId. */
  taskId?: string | null;
  /** What the run does for the user, e.g. "review-contract". */
  feature?: string | null;
  /** The app's own names and values, to group and filter by: text, numbers, true or false. */
  properties?: Record<string, unknown> | null;
  parentProvider?: string | null;
  parentRequestId?: string | null;
  callName?: string | null;
  /** The app's functions that made the call, nearest first. Filled in from the stack when left out. */
  code?: string[] | null;
  /** What was sent and what came back. Kept only when the app asks for content (see content.ts). */
  input?: unknown;
  output?: unknown;
}

export interface Rec extends RecordInput {
  model: string | null;
  phase: Phase;
  units: Record<string, number>;
  settings: Record<string, unknown>;
  id: string;
  recordedAt: number;
  project?: string; // which project's key sends it; never on the wire
  request?: Context[typeof REQUEST]; // the request it was made in: its user may be known only later; never on the wire
}

/**
 * A record with the who and the where filled in from `ctx` (the context when the call was made: the current one
 * when not given), and the app's functions from the stack (or `functions`, read where the call was made).
 */
export function newRecord(input: RecordInput, ctx: Context = current(), functions?: string[] | null): Rec {
  const phase = input.phase ?? 'call';
  if (phase === 'finish') ctx = withoutRequestsRun(ctx);
  const run = input.runId !== undefined ? input.runId : input.taskId !== undefined ? input.taskId : ctx.runId;
  const rec: Rec = {
    ...input,
    model: input.model ?? null,
    phase,
    units: input.units ?? {},
    settings: input.settings ?? {},
    userId: input.userId !== undefined ? input.userId : ctx.userId,
    customerId: input.customerId !== undefined ? input.customerId : ctx.customerId,
    groupId: input.groupId !== undefined ? input.groupId : ctx.groupId,
    runId: run,
    taskId: run,
    feature: input.feature !== undefined ? input.feature : ctx.feature,
    properties: input.properties !== undefined ? input.properties : ctx.properties,
    parentProvider: input.parentProvider !== undefined ? input.parentProvider : ctx.parentProvider,
    parentRequestId: input.parentRequestId !== undefined ? input.parentRequestId : ctx.parentRequestId,
    callName: input.callName !== undefined ? input.callName : ctx.callName,
    id: randomUUID().replace(/-/g, ''),
    recordedAt: Date.now() / 1000,
    project: ctx.project,
    request: ctx[REQUEST],
    input: keepsContent() ? keep(input.input) : undefined,
    output: keepsContent() ? keep(input.output) : undefined,
  };
  if (input.code === undefined && phase !== 'finish') {
    const found = functions !== undefined ? functions : code.functions();
    rec.code = found && found.length ? found : null;
  }
  return rec;
}

export function toWire(r: Rec): Record<string, unknown> {
  const userId = r.userId === undefined ? r.request?.user() : r.userId;
  const customerId = r.customerId === undefined ? r.request?.customer(userId ?? undefined) : r.customerId;
  const wire: Record<string, unknown> = {
    id: r.id,
    phase: r.phase,
    recorded_at: r.recordedAt,
    'gen_ai.provider.name': r.provider,
    'gen_ai.request.model': r.model,
    'gen_ai.response.id': r.requestId,
    status: r.status,
    'error.type': errorType(r.errorType),
    'error.message': message(r.errorMessage),
    started_at: r.startedAt,
    duration_s: r.durationS,
    units: numbers(r.units),
    settings: jsonable(r.settings),
    call_id: r.callId,
    attempt: r.attempt,
    user_id: userId,
    customer_id: customerId,
    group_id: r.groupId,
    task_id: r.runId, // the name every server reads, older ones included
    feature: r.feature,
    properties: cleanProperties(r.properties),
    parent_provider: r.parentProvider,
    parent_request_id: r.parentRequestId,
    call_name: r.callName,
    'code.functions': r.code?.length ? r.code.slice(0, code.DEPTH).map((f) => String(f).slice(0, 300)) : null,
    input: r.input,
    output: r.output,
  };
  for (const key of Object.keys(wire)) {
    const v = wire[key];
    if (v === null || v === undefined || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0)) {
      delete wire[key];
    }
  }
  return wire;
}

function numbers(units: Record<string, unknown> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(units ?? {})) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** Kept as given. Only a value that can't be sent as JSON is left out. */
function jsonable(settings: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings ?? {})) {
    if (v === undefined) continue;
    try {
      const text = JSON.stringify(v, (_key, value) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('not JSON');
        if (typeof value === 'bigint') throw new Error('not JSON');
        return value;
      });
      if (text === undefined) continue;
      out[k] = JSON.parse(text);
    } catch {
      // left out
    }
  }
  return out;
}

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A last check that errorType is a code, whatever a hook put there. */
function errorType(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return asCode(value) ?? 'error';
}

/**
 * `value` when it looks like a code ("content_policy_violation", "INVALID_ARGUMENT", "429"), else null: a
 * provider's free text (a reason, a message) is not a code; it goes in errorMessage.
 */
export function asCode(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value)) value = String(value);
  return typeof value === 'string' && CODE.test(value) ? value : null;
}

/**
 * What goes in errorType for an error: a code it carries when it looks like one (ECONNREFUSED, UND_ERR_SOCKET),
 * its own or its cause's, else its class name. Its message goes in errorMessage.
 */
export function errorName(error: unknown): string {
  try {
    const e = error as { name?: unknown; code?: unknown; cause?: { code?: unknown; name?: unknown } } | null;
    const own = asCode(e?.code);
    if (own && !/^\d+$/.test(own)) return own;
    const cause = asCode(e?.cause?.code);
    if (cause) return cause;
    const name = asCode(e?.name);
    if (name && name !== 'Error') return name;
    const ctor = asCode((error as object | null)?.constructor?.name);
    return ctor ?? 'Error';
  } catch {
    return 'Error';
  }
}

/**
 * Whether an error only says the app stopped waiting: it aborted the request, or a timeout around the wait ran
 * out. The provider may still be running the call, and billing it, so this isn't the call failing.
 */
export function cancelled(error: unknown): boolean {
  try {
    const e = error as { name?: unknown; code?: unknown; cause?: { name?: unknown; code?: unknown } } | null;
    const names = [e?.name, e?.cause?.name, (error as object | null)?.constructor?.name];
    if (names.some((n) => n === 'AbortError' || n === 'TimeoutError' || n === 'APIUserAbortError' || n === 'APIConnectionTimeoutError')) {
      return true;
    }
    const codes = [e?.code, e?.cause?.code];
    return codes.some((c) => c === 'ABORT_ERR' || c === 'UND_ERR_ABORTED' || c === 'UND_ERR_HEADERS_TIMEOUT' || c === 'UND_ERR_BODY_TIMEOUT' || c === 'ETIMEDOUT' || c === 'ECONNABORTED');
  } catch {
    return false;
  }
}

// --- error messages -------------------------------------------------------------------------------------

export const MESSAGE_LIMIT = 2000; // characters of an error message kept on a record
// A URL's query and fragment, taken out of a message: a key can be sent there (Google's ?key=...).
const URL_QUERY = /(https?:\/\/[^\s?#'"<>]*)[?#][^\s'"<>]*/g;

/**
 * Why a call failed, in words, from what a hook has: an error, or the body of an error answer. Cut to 2,000
 * characters, whitespace collapsed, a URL's query taken out; null when there is nothing useful. Never throws.
 *
 * - An error: the provider's message when the error kept the answer (`.body`, `.error`, axios' `.response.data`),
 *   else its message, with its cause's ("fetch failed: connect ECONNREFUSED ...").
 * - A body: { error: { message } }, { error: "..." }, { detail: "..." or [{ msg }] } (fal), { message } or { msg };
 *   or a short text.
 */
export function errorMessage(source: unknown): string | null {
  try {
    if (source instanceof Error) return message(fromError(source));
    return message(fromBody(source));
  } catch {
    return null;
  }
}

function fromError(error: Error): string | null {
  const e = error as Error & { body?: unknown; error?: unknown; response?: { data?: unknown } };
  const found = fromBody(e.body) ?? (typeof e.error === 'object' ? fromBody(e.error) : null) ?? fromBody(e.response?.data);
  if (found) return found;
  const own = typeof e.message === 'string' ? e.message.trim() : '';
  const cause = (e as { cause?: unknown }).cause;
  const because = cause instanceof Error && typeof cause.message === 'string' ? cause.message.trim() : '';
  if (own && because && !own.includes(because)) return `${own}: ${because}`;
  return own || because || null;
}

function fromBody(body: unknown, depth = 0): string | null {
  if (depth > 5) return null;
  if (typeof body === 'string') {
    const text = body.trim();
    return !text || text.startsWith('<') ? null : text; // an HTML page says nothing useful
  }
  if (Array.isArray(body)) return body.length === 1 ? fromBody(body[0], depth + 1) : null;
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const error = b.error;
  if (typeof error === 'object' && error !== null && !Array.isArray(error)) {
    const found = fromBody(error, depth + 1);
    if (found) return found;
  } else if (typeof error === 'string' && error.trim()) {
    return error;
  }
  const detail = b.detail;
  if (typeof detail === 'string' && detail.trim()) return detail;
  if (Array.isArray(detail)) {
    // fal's (and FastAPI's) [{ msg, type, loc }]
    const msgs = detail.filter((d) => typeof d === 'object' && d !== null && typeof d.msg === 'string' && d.msg).map((d) => d.msg as string);
    if (msgs.length) return msgs.join('; ');
  }
  for (const key of ['message', 'msg', 'Message']) {
    const value = b[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/** A last check that errorMessage is short text, whatever a hook put there. */
function message(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.split(/\s+/).filter(Boolean).join(' ').replace(URL_QUERY, '$1');
  if (!text) return null;
  const chars = Array.from(text); // counted as the Python library counts them: by character
  return chars.length <= MESSAGE_LIMIT ? text : chars.slice(0, MESSAGE_LIMIT - 1).join('') + '…';
}
