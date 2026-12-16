// Anthropic's models, wherever they're called: Anthropic's API (api.anthropic.com), AWS Bedrock (any model, through
// invoke or converse, streamed or not), Azure AI Foundry (/anthropic/ on a Foundry resource) and Vertex AI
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
// (or the stream's error event) says it.

import { get, headerNumber, num, put, type Exchange, type Watcher } from '../http/exchange.js';
import { asCode } from '../record.js';
import { emit, failure, firstCode, httpMessage, keyHint, recordFor, text } from './common.js';
import { AZURE, isAzureHost, VERTEX } from './openai.js';

export const ANTHROPIC = 'anthropic';
export const BEDROCK = 'aws.bedrock';

const BEDROCK_HOST = /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/;
const BEDROCK_CALL = /^\/model\/([^/]+)\/(invoke|invoke-with-response-stream|converse|converse-stream)$/;
const VERTEX_CALL = /\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/anthropic\/models\/([^/:]+):(rawPredict|streamRawPredict)$/;

function isFoundry(host: string): boolean {
  return isAzureHost(host) || host.endsWith('.azure.anthropic.com');
}

type Kind = { provider: string; model?: string; place: Record<string, string> } | null;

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
  if (!messages) return null;
  if (isFoundry(ex.host)) return { provider: AZURE, place: { azure_resource: ex.host.split('.')[0] } };
  const hint = keyHint(ex.requestHeader('x-api-key') ?? ex.requestHeader('authorization'));
  return { provider: ANTHROPIC, place: hint ? { key_hint: hint } : {} };
}

export function anthropicUnits(answer: any, ex?: Exchange): Record<string, number> {
  const u: Record<string, number> = {};
  const usage = get(answer, 'usage');
  const metrics = get(answer, 'amazon-bedrock-invocationMetrics');
  if (num(get(usage, 'input_tokens')) !== undefined || num(get(usage, 'output_tokens')) !== undefined) {
    // Anthropic's own words (the API, Bedrock's invoke, Foundry, Vertex): input_tokens leaves the cache out.
    const read = num(get(usage, 'cache_read_input_tokens')) ?? 0;
    const written = num(get(usage, 'cache_creation_input_tokens')) ?? 0;
    const input = num(get(usage, 'input_tokens'));
    if (input !== undefined) u.input_tokens = input + read + written;
    if (read) u.cached_input_tokens = read;
    if (written) u.cache_write_input_tokens = written;
    const hour = num(get(usage, 'cache_creation', 'ephemeral_1h_input_tokens'));
    if (hour) u.cache_write_1h_input_tokens = hour;
    put(u, 'output_tokens', get(usage, 'output_tokens'));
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
  const speed = get(body, 'speed');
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
  emit(
    recordFor(ex, {
      provider: k.provider,
      model,
      requestId,
      status: f ? f.status : errorType ? 'error' : 'ok',
      errorType: f ? f.errorType : errorType,
      errorMessage: f ? f.errorMessage : errorType ? message : null,
      units: answer ? anthropicUnits(answer, ex) : {},
      settings,
    }),
  );
}

export const anthropicWatcher: Watcher = {
  name: 'anthropic',
  accepts(host, path) {
    if (host === 'api.anthropic.com') return true;
    if (BEDROCK_HOST.test(host)) return true;
    if (host.endsWith('.azure.anthropic.com')) return true;
    if (isAzureHost(host)) return path.includes('/anthropic/');
    return (host === 'aiplatform.googleapis.com' || host.endsWith('-aiplatform.googleapis.com')) && path.includes('/publishers/anthropic/');
  },
  wantsBody(ex) {
    return kind(ex) !== null;
  },
  seen(ex, body) {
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
