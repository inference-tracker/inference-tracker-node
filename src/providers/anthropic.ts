// Anthropic's models, wherever they're called: Anthropic's API (api.anthropic.com, or through AWS or Google Cloud), AWS
// Bedrock (any model, through invoke or converse, streamed or not, and Bedrock's Anthropic route), Azure AI Foundry (/anthropic/ on a Foundry resource) and Vertex AI
// (publishers/anthropic). Whatever sends the request: @anthropic-ai/sdk and its Bedrock, Foundry and Vertex
// clients, the Vercel AI SDK's anthropic and amazon-bedrock providers, the AWS SDK's BedrockRuntimeClient, fetch.
//
// One "call" record per message: the model (for Bedrock, the model or inference profile id in the address, as the
// Python library records it), the request id (Bedrock: x-amzn-requestid; the others: the message id), and the
// tokens as the bill counts them: input_tokens is all of the input, cached or not, with the parts read from and
// written to the prompt cache (cached_input_tokens, cache_write_input_tokens; the hour-long cache's writes apart as
// cache_write_1h_input_tokens, since they cost more); output_tokens; web searches. Settings that change the price:
// service tier, speed, the region the call was kept in, the thinking budget, Bedrock's latency mode, and where the
// call went (AWS region, Azure resource, Google project). A failed call carries the error's message as the answer
// (or the stream's error event) says it. Tokens a server-side compaction used are added in: the answer reports them
// apart, and the bill doesn't. A model the advisor tool asked is a "call" of its own, made by this one, since it's
// billed at its own price.
//
// A batch (/v1/messages/batches) is recorded when the app reads its results: one "call" per message, with service_tier
// "batch" (billed at half price), and the user, feature and run the batch was made with when the same process reads it.
// Reading the results again adds nothing: each message's record has the same id every time.

import { createHash } from 'node:crypto';
import { answered } from '../content.js';
import type { Context } from '../context.js';
import { get, headerNumber, num, put, type Exchange, type Watcher } from '../http/exchange.js';
import { asCode, errorMessage, newRecord, type Rec } from '../record.js';
import { emit, failure, firstCode, httpMessage, keyHint, recordFor, text } from './common.js';
import { AZURE, isAzureHost, VERTEX } from './openai.js';

export const ANTHROPIC = 'anthropic';
export const BEDROCK = 'aws.bedrock';

const BEDROCK_HOST = /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/;
const BEDROCK_CALL = /^\/model\/([^/]+)\/(invoke|invoke-with-response-stream|converse|converse-stream)$/;
// Anthropic's own API on Bedrock: bedrock-mantle.<region>.api.aws, and bedrock.<region>.amazonaws.com for batches.
const BEDROCK_OWN = /^bedrock(?:-mantle)?\.([a-z0-9-]+)\.(?:api\.aws|amazonaws\.com)$/;
// Anthropic's API through a cloud: billed and answered by Anthropic.
const ON_AWS = /^aws-external-anthropic\.([a-z0-9-]+)\.api\.aws$/;
const ON_GOOGLE = 'claude.googleapis.com';
const BATCHES = /\/v1\/messages\/batches(?:\/([^/]+?)(\/results)?)?$/;
const VERTEX_CALL = /\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/anthropic\/models\/([^/:]+):(rawPredict|streamRawPredict)$/;

function isFoundry(host: string): boolean {
  return isAzureHost(host) || host.endsWith('.azure.anthropic.com');
}

type Kind = { provider: string; model?: string; place: Record<string, string> } | null;

function own(host: string): boolean {
  return host === 'api.anthropic.com' || ON_AWS.test(host) || host === ON_GOOGLE;
}

/** Whose bill a request to Anthropic's own routes is on, and where on it. */
function where(ex: Exchange): { provider: string; place: Record<string, string> } {
  const bedrock = BEDROCK_OWN.exec(ex.host);
  if (bedrock) return { provider: BEDROCK, place: { aws_region: bedrock[1] } };
  if (isFoundry(ex.host)) return { provider: AZURE, place: { azure_resource: ex.host.split('.')[0] } };
  const aws = ON_AWS.exec(ex.host);
  if (aws) return { provider: ANTHROPIC, place: { aws_region: aws[1] } };
  if (ex.host === ON_GOOGLE) {
    const project = /\/projects\/([^/]+)/.exec(ex.path)?.[1];
    return { provider: ANTHROPIC, place: project ? { gcp_project: decodeURIComponent(project) } : {} };
  }
  const hint = keyHint(ex.requestHeader('x-api-key') ?? ex.requestHeader('authorization'));
  return { provider: ANTHROPIC, place: hint ? { key_hint: hint } : {} };
}

function kind(ex: Exchange): Kind {
  if (ex.method !== 'POST') return null;
  const bedrock = BEDROCK_HOST.exec(ex.host);
  if (bedrock) {
    const m = BEDROCK_CALL.exec(ex.path);
    return m ? { provider: BEDROCK, model: decodeURIComponent(m[1]), place: { aws_region: bedrock[1] } } : null;
  }
  if (ex.host === 'aiplatform.googleapis.com' || ex.host.endsWith('-aiplatform.googleapis.com')) {
    const m = VERTEX_CALL.exec(ex.path);
    return m ? { provider: VERTEX, model: decodeURIComponent(m[3]), place: { gcp_project: m[1] } } : null;
  }
  const messages = /\/v1\/messages$/.test(ex.path); // not /v1/messages/batches or /count_tokens
  return messages ? where(ex) : null;
}

/** Anthropic's input_tokens leaves out what was read from or written to the cache; here it's all of the input. */
function tokens(usage: any): Record<string, number> {
  const u: Record<string, number> = {};
  const read = num(get(usage, 'cache_read_input_tokens')) ?? 0;
  const written = num(get(usage, 'cache_creation_input_tokens')) ?? 0;
  const input = num(get(usage, 'input_tokens'));
  if (input !== undefined) u.input_tokens = input + read + written;
  if (read) u.cached_input_tokens = read;
  if (written) u.cache_write_input_tokens = written;
  const hour = num(get(usage, 'cache_creation', 'ephemeral_1h_input_tokens'));
  if (hour) u.cache_write_1h_input_tokens = hour;
  put(u, 'output_tokens', get(usage, 'output_tokens'));
  return u;
}

function steps(usage: any): any[] {
  const found = get(usage, 'iterations');
  return Array.isArray(found) ? found : [];
}

export function anthropicUnits(answer: any, ex?: Exchange): Record<string, number> {
  const u: Record<string, number> = {};
  const usage = get(answer, 'usage');
  const metrics = get(answer, 'amazon-bedrock-invocationMetrics');
  if (num(get(usage, 'input_tokens')) !== undefined || num(get(usage, 'output_tokens')) !== undefined) {
    // Anthropic's own words (the API, Bedrock's invoke, Foundry, Vertex): input_tokens leaves the cache out.
    Object.assign(u, tokens(usage));
    for (const step of steps(usage)) {
      if (get(step, 'type') !== 'compaction') continue; // billed, and left out of the message's own totals
      for (const [name, n] of Object.entries(tokens(step))) u[name] = (u[name] ?? 0) + n;
    }
    const searches = num(get(usage, 'server_tool_use', 'web_search_requests'));
    if (searches) u.web_search_requests = searches;
    const fetches = num(get(usage, 'server_tool_use', 'web_fetch_requests'));
    if (fetches) u.web_fetch_requests = fetches;
  } else if (num(get(usage, 'inputTokens')) !== undefined || num(get(usage, 'outputTokens')) !== undefined) {
    // Bedrock's converse: inputTokens leaves the cache out too.
    const read = num(get(usage, 'cacheReadInputTokens')) ?? 0;
    const written = num(get(usage, 'cacheWriteInputTokens')) ?? 0;
    const input = num(get(usage, 'inputTokens'));
    if (input !== undefined) u.input_tokens = input + read + written;
    if (read) u.cached_input_tokens = read;
    if (written) u.cache_write_input_tokens = written;
    put(u, 'output_tokens', get(usage, 'outputTokens'));
  } else {
    // Bedrock's own count: the last event of a stream, or the headers of an answer.
    const input = num(get(metrics, 'inputTokenCount')) ?? (ex && headerNumber(ex, 'x-amzn-bedrock-input-token-count'));
    const output = num(get(metrics, 'outputTokenCount')) ?? (ex && headerNumber(ex, 'x-amzn-bedrock-output-token-count'));
    const read = num(get(metrics, 'cacheReadInputTokenCount')) ?? (ex && headerNumber(ex, 'x-amzn-bedrock-cache-read-input-token-count')) ?? 0;
    const written = num(get(metrics, 'cacheWriteInputTokenCount')) ?? (ex && headerNumber(ex, 'x-amzn-bedrock-cache-write-input-token-count')) ?? 0;
    if (input !== undefined) u.input_tokens = input + read + written;
    if (read) u.cached_input_tokens = read;
    if (written) u.cache_write_input_tokens = written;
    if (output !== undefined) u.output_tokens = output;
  }
  return u;
}

function settingsOf(body: any, answer: any, place: Record<string, string>): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  const tier = get(answer, 'usage', 'service_tier') ?? get(body, 'service_tier');
  if (tier) s.service_tier = tier;
  const speed = get(answer, 'usage', 'speed') ?? get(body, 'speed');
  if (speed) s.speed = speed;
  const geo = get(answer, 'usage', 'inference_geo') ?? get(body, 'inference_geo');
  if (geo) s.inference_geo = geo;
  const budget = get(body, 'thinking', 'budget_tokens') ?? get(body, 'additionalModelRequestFields', 'thinking', 'budget_tokens');
  if (budget !== undefined) s.thinking_budget = budget;
  const latency = get(body, 'performanceConfig', 'latency');
  if (latency) s.latency = latency;
  return { ...s, ...place };
}

function errorOf(ex: Exchange, answer: any): string {
  const amz = (ex.header('x-amzn-errortype') ?? '').split(':')[0];
  return firstCode(amz, get(answer, 'error', 'type'), get(answer, '__type'), get(answer, 'error', 'code')) ?? `http_${ex.status}`;
}

function record(ex: Exchange, k: NonNullable<Kind>, answer: any, errorType: string | null, error?: unknown, message: string | null = null): void {
  const body = ex.requestJson();
  const requested = k.model ?? text(get(body, 'model'));
  let model = requested ?? null;
  const settings = settingsOf(body, answer, k.place);
  if (k.provider !== BEDROCK && k.provider !== VERTEX) {
    const answered = text(get(answer, 'model'));
    if (answered && answered !== model) {
      if (model) settings.requested_model = model;
      model = answered;
    }
  }
  const requestId =
    k.provider === BEDROCK
      ? ex.header('x-amzn-requestid') ?? null
      : text(get(answer, 'id')) ?? ex.header('request-id') ?? ex.header('x-request-id') ?? ex.header('apim-request-id') ?? null;
  const f = error !== undefined ? failure(error) : null;
  const rec = recordFor(ex, {
    provider: k.provider,
    model,
    requestId,
    status: f ? f.status : errorType ? 'error' : 'ok',
    errorType: f ? f.errorType : errorType,
    errorMessage: f ? f.errorMessage : errorType ? message : null,
    units: answer ? anthropicUnits(answer, ex) : {},
    settings,
  });
  emit(rec);
  advisors(rec, get(answer, 'usage'), ex.ctx);
}

/** The advisor tool's model answers inside the same request and is billed at its own price: a call of its own. */
function advisors(askedBy: Rec, usage: any, ctx: Context): void {
  for (const step of steps(usage)) {
    const model = text(get(step, 'model'));
    if (get(step, 'type') !== 'advisor_message' || !model) continue;
    emit(
      newRecord(
        {
          provider: askedBy.provider,
          model,
          status: 'ok',
          startedAt: askedBy.startedAt,
          units: tokens(step),
          settings: { ...askedBy.settings, advisor: true },
          parentProvider: askedBy.provider,
          parentRequestId: askedBy.requestId,
        },
        ctx,
        askedBy.code,
      ),
    );
  }
}

// --- batches ----------------------------------------------------------------------------------------------

interface Batch {
  ctx?: Context; // who it was made for, when it was made here
  code?: string[] | null;
  createdAt?: number;
  endedAt?: number;
}

const batches = new Map<string, Batch>();
const MAX_BATCHES = 1000;

function batchOf(id: string): Batch {
  let batch = batches.get(id);
  if (!batch) {
    batch = {};
    batches.set(id, batch);
    while (batches.size > MAX_BATCHES) batches.delete(batches.keys().next().value as string);
  }
  return batch;
}

/** What a request about a batch is: making one, looking it up, or reading its results. */
function batchRequest(ex: Exchange): { make?: true; id?: string; results?: true } | null {
  const m = BATCHES.exec(ex.path);
  if (!m || (!own(ex.host) && !BEDROCK_OWN.test(ex.host) && !isFoundry(ex.host))) return null;
  if (ex.method === 'POST') return m[1] ? null : { make: true };
  if (ex.method !== 'GET' || !m[1]) return null;
  return m[2] ? { id: decodeURIComponent(m[1]), results: true } : { id: decodeURIComponent(m[1]) };
}

function sawBatch(ex: Exchange, made: boolean, answer: any): void {
  const id = text(get(answer, 'id'));
  if (!id || !ex.ok) return;
  const batch = batchOf(id);
  if (made) {
    batch.ctx = ex.ctx;
    batch.code = ex.code;
  }
  batch.createdAt = time(get(answer, 'created_at')) ?? batch.createdAt;
  batch.endedAt = time(get(answer, 'ended_at')) ?? batch.endedAt;
}

function time(value: unknown): number | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms / 1000 : undefined;
}

/** One line of a batch's results: one message. */
function batchLine(ex: Exchange, id: string, line: any): void {
  const kindOf = get(line, 'result', 'type');
  if (typeof kindOf !== 'string') return;
  const batch = batchOf(id);
  const { provider, place } = where(ex);
  const worked = kindOf === 'succeeded';
  const message = worked ? get(line, 'result', 'message') : undefined;
  const error = get(line, 'result', 'error');
  const settings = { ...settingsOf(undefined, message, place), service_tier: 'batch' };
  const rec = newRecord(
    {
      provider,
      model: text(get(message, 'model')) ?? null,
      requestId: text(get(message, 'id')) ?? null,
      status: worked ? 'ok' : kindOf === 'canceled' ? 'cancelled' : 'error',
      errorType: worked ? null : firstCode(get(error, 'error', 'type'), kindOf),
      errorMessage: worked ? null : errorMessage(get(error, 'error', 'message')),
      startedAt: batch.createdAt,
      durationS: batch.createdAt && batch.endedAt ? Math.max(0, Math.round((batch.endedAt - batch.createdAt) * 1000) / 1000) : undefined,
      units: message ? anthropicUnits(message) : {},
      settings,
      output: answered(message),
    },
    batch.ctx ?? ex.ctx,
    batch.code ?? ex.code,
  );
  // The same id however often the results are read (the Python library's too): the server keeps the first.
  rec.id = createHash('sha256').update(`anthropic-batch|${id}|${get(line, 'custom_id')}`).digest('hex').slice(0, 32);
  emit(rec);
  advisors(rec, get(message, 'usage'), batch.ctx ?? ex.ctx);
}

export const anthropicWatcher: Watcher = {
  name: 'anthropic',
  accepts(host, path) {
    if (own(host) || BEDROCK_OWN.test(host)) return true;
    if (BEDROCK_HOST.test(host)) return true;
    if (host.endsWith('.azure.anthropic.com')) return true;
    if (isAzureHost(host)) return path.includes('/anthropic/');
    return (host === 'aiplatform.googleapis.com' || host.endsWith('-aiplatform.googleapis.com')) && path.includes('/publishers/anthropic/');
  },
  wantsBody(ex) {
    return kind(ex) !== null || batchRequest(ex) !== null;
  },
  readsLines(ex) {
    return batchRequest(ex)?.results === true;
  },
  line(ex, value) {
    batchLine(ex, batchRequest(ex)!.id!, value);
  },
  seen(ex, body) {
    const batch = batchRequest(ex);
    if (batch) {
      if (!batch.results) sawBatch(ex, batch.make === true, body);
      return;
    }
    const k = kind(ex);
    if (!k) return;
    let answer = body && typeof body === 'object' ? body : {};
    let errorType: string | null = typeof answer.error_code === 'string' ? asCode(answer.error_code) : null;
    let message: string | null = errorType && typeof answer.error_message === 'string' ? answer.error_message : null; // a stream that failed
    if (!ex.ok) {
      errorType = errorOf(ex, answer);
      message = httpMessage(ex, body);
      answer = {};
    }
    record(ex, k, answer, errorType, undefined, message);
  },
  failed(ex) {
    const k = kind(ex);
    if (k) record(ex, k, null, null, ex.error);
  },
};
