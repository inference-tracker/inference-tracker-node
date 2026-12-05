// One record per inference call: who it was for, what was called, and what it used.
//
// Never holds prompts, images, URLs or outputs. Cost is not here either: it comes from the provider's bill,
// matched by request id or split by the usage in `units`.
//
// A call can be recorded in two parts when its result arrives somewhere else (fal's queue with a webhook, Veo's
// long-running operations): a "start" record when it is sent and a "finish" record when the result comes back.
// The server joins them on provider + request id. A call seen from start to end in one place is one "call" record.
//
// The wire format is the Python library's, field for field: fields that OpenTelemetry's GenAI conventions name
// use those names.

import { randomUUID } from 'node:crypto';
import * as code from './code.js';
import { current, type Context } from './context.js';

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
  /** The error's class name or the provider's code, never a message. */
  errorType?: string | null;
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
  taskId?: string | null;
  parentProvider?: string | null;
  parentRequestId?: string | null;
  callName?: string | null;
  /** The app's functions that made the call, nearest first. Filled in from the stack when left out. */
  code?: string[] | null;
}

export interface Rec extends RecordInput {
  model: string | null;
  phase: Phase;
  units: Record<string, number>;
  settings: Record<string, unknown>;
  id: string;
  recordedAt: number;
  project?: string; // which project's key sends it; never on the wire
}

/**
 * A record with the who and the where filled in from `ctx` (the context when the call was made: the current one
 * when not given), and the app's functions from the stack (or `functions`, read where the call was made).
 */
export function newRecord(input: RecordInput, ctx: Context = current(), functions?: string[] | null): Rec {
  const phase = input.phase ?? 'call';
  const rec: Rec = {
    ...input,
    model: input.model ?? null,
    phase,
    units: input.units ?? {},
    settings: input.settings ?? {},
    userId: input.userId !== undefined ? input.userId : ctx.userId,
    taskId: input.taskId !== undefined ? input.taskId : ctx.taskId,
    parentProvider: input.parentProvider !== undefined ? input.parentProvider : ctx.parentProvider,
    parentRequestId: input.parentRequestId !== undefined ? input.parentRequestId : ctx.parentRequestId,
    callName: input.callName !== undefined ? input.callName : ctx.callName,
    id: randomUUID().replace(/-/g, ''),
    recordedAt: Date.now() / 1000,
    project: ctx.project,
  };
  if (input.code === undefined && phase !== 'finish') {
    const found = functions !== undefined ? functions : code.functions();
    rec.code = found && found.length ? found : null;
  }
  return rec;
}

export function toWire(r: Rec): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    id: r.id,
    phase: r.phase,
    recorded_at: r.recordedAt,
    'gen_ai.provider.name': r.provider,
    'gen_ai.request.model': r.model,
    'gen_ai.response.id': r.requestId,
    status: r.status,
    'error.type': errorType(r.errorType),
    started_at: r.startedAt,
    duration_s: r.durationS,
    units: numbers(r.units),
    settings: jsonable(r.settings),
    call_id: r.callId,
    attempt: r.attempt,
    user_id: r.userId,
    task_id: r.taskId,
    parent_provider: r.parentProvider,
    parent_request_id: r.parentRequestId,
    call_name: r.callName,
    'code.functions': r.code?.length ? r.code.slice(0, code.DEPTH).map((f) => String(f).slice(0, 300)) : null,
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
 * provider's free text (a reason, a message) can quote the input, so it never goes on a record.
 */
export function asCode(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value)) value = String(value);
  return typeof value === 'string' && CODE.test(value) ? value : null;
}

/**
 * What goes in errorType for an error: a code it carries when it looks like one (ECONNREFUSED, UND_ERR_SOCKET),
 * its own or its cause's, else its class name. Never the message: it can quote the input.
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
