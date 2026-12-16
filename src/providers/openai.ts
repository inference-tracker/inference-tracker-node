// OpenAI's API, Azure OpenAI and Azure AI Foundry, and Vertex AI's OpenAI-compatible endpoint: whatever sends the
// request (the openai package of any version, the Vercel AI SDK's openai and azure providers, plain fetch).
//
// One "call" record per POST to an inference endpoint, the same as the Python library's: the model the answer
// names (the requested one, an Azure deployment for example, goes in settings when it differs), the answer's id
// (x-request-id when it has none), the usage it reports (tokens by kind, images), and settings that change the
// price (reasoning effort, service tier, image size, quality, count). Azure calls note their resource (the first
// part of the host), which is how Azure's bill is split; OpenAI's own note the key's hint; Vertex's the project
// and location, with tokens named as the google watcher names them. Streams are read as they go, and recorded with
// the usage their last event reports (a chat completions stream reports it only with
// stream_options: { include_usage: true }, which isn't added here: it would change what the app receives).
//
// A failed call carries the error's message as the answer (or the stream's error event) says it.
//
// A RunPod serverless endpoint's OpenAI-compatible route (https://api.runpod.ai/v2/<endpoint id>/openai/v1, vLLM
// workers) is recorded as provider "runpod", with the model as sent and the endpoint id as runpod_endpoint.
//
// Not recorded: files, uploads, batches, fine-tuning, vector stores, the Agents SDK's trace uploads
// (/v1/traces/ingest) and other requests that aren't inference.

import { get, numberish, put, type Exchange, type Watcher } from '../http/exchange.js';
import { asCode } from '../record.js';
import { emit, failure, firstCode, httpMessage, keyHint, recordFor, text } from './common.js';
import { HOST as RUNPOD_HOST, OPENAI_ROUTE as RUNPOD_ROUTE, PROVIDER as RUNPOD } from './runpod.js';

export const OPENAI = 'openai';
export const AZURE = 'azure.ai.openai';
export const VERTEX = 'gcp.vertex_ai';

const AZURE_HOSTS = ['.openai.azure.com', '.services.ai.azure.com', '.cognitiveservices.azure.com'];
const NOT_CALLS = new Set([
  'files', 'uploads', 'batches', 'fine_tuning', 'vector_stores', 'containers', 'assistants', 'threads',
  'organization', 'projects', 'evals', 'conversations', 'chatkit', 'models', 'realtime', 'traces',
]);
const ENDPOINTS: Record<string, string> = { chat: 'chat', completions: 'chat', embeddings: 'embeddings', images: 'images', moderations: 'moderations' };
export const SETTINGS = ['service_tier', 'size', 'quality', 'n', 'background', 'output_format', 'input_fidelity'] as const;
const MEDIA = new Set(['image_url', 'input_image', 'input_audio', 'input_file', 'file', 'image', 'audio', 'video_url']);

type Route = string | null | false; // an endpoint kind; null: read the answer by its shape; false: not a call

export function isAzureHost(host: string): boolean {
  return AZURE_HOSTS.some((h) => host.endsWith(h));
}

function isVertexHost(host: string): boolean {
  return host === 'aiplatform.googleapis.com' || host.endsWith('-aiplatform.googleapis.com');
}

interface Where {
  provider: string;
  place: Record<string, string>;
}

function where(ex: Exchange): Where {
  if (isVertexHost(ex.host)) {
    const m = /\/projects\/([^/]+)\/locations\/([^/]+)/.exec(ex.path);
    return { provider: VERTEX, place: m ? { gcp_project: m[1], gcp_location: m[2] } : {} };
  }
  if (isAzureHost(ex.host)) return { provider: AZURE, place: { azure_resource: ex.host.split('.')[0] } };
  if (ex.host === RUNPOD_HOST) {
    const m = RUNPOD_ROUTE.exec(ex.path);
    return { provider: RUNPOD, place: m ? { runpod_endpoint: decodeURIComponent(m[1]) } : {} };
  }
  const hint = keyHint(ex.requestHeader('authorization'));
  return { provider: OPENAI, place: hint ? { key_hint: hint } : {} };
}

function route(ex: Exchange): Route {
  if (ex.method !== 'POST') return false;
  let parts = ex.path.split('/').filter(Boolean);
  if (isVertexHost(ex.host)) {
    const at = parts.indexOf('openapi');
    if (at < 0) return false;
    parts = parts.slice(at + 1);
    if (!parts.length) return false;
    return ENDPOINTS[parts[0]] ?? 'responses';
  }
  if (isAzureHost(ex.host)) {
    if (parts.includes('images')) return 'images';
    if (!parts.length || parts[parts.length - 1] === 'cancel' || parts.some((p) => NOT_CALLS.has(p))) return false;
    for (const p of parts) {
      if (ENDPOINTS[p] || p === 'responses') return ENDPOINTS[p] ?? 'responses';
    }
    return null; // a model with a route of its own (FLUX.2-pro at /flux-2-pro): read by the answer's shape
  }
  if (ex.host === RUNPOD_HOST) {
    const m = RUNPOD_ROUTE.exec(ex.path); // only the OpenAI-compatible route; jobs are the runpod watcher's
    if (!m) return false;
    parts = (m[2] ?? '').split('/').filter(Boolean);
  }
  if (parts.length && /^v\d+$/.test(parts[0])) parts = parts.slice(1);
  if (!parts.length || NOT_CALLS.has(parts[0]) || parts[parts.length - 1] === 'cancel') return false;
  return ENDPOINTS[parts[0]] ?? 'responses';
}

function byShape(answer: any): string {
  const data = get(answer, 'data');
  if (Array.isArray(data) && data.some((d) => get(d, 'b64_json') || get(d, 'url'))) return 'images';
  return 'responses';
}

/** An Azure deployment named in the address (/openai/deployments/<name>/...), the model asked for there. */
function deployment(ex: Exchange): string | undefined {
  const m = /\/deployments\/([^/]+)\//.exec(ex.path);
  return m ? decodeURIComponent(m[1]) : undefined;
}

function vertexModel(model: unknown): string | undefined {
  if (typeof model !== 'string' || !model) return undefined;
  return model.startsWith('google/') ? model.slice('google/'.length) : model;
}

function hasMedia(value: any, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some((v) => hasMedia(v, depth + 1));
  if (typeof value !== 'object') return false;
  if (typeof value.type === 'string' && MEDIA.has(value.type)) return true;
  return Array.isArray(value.content) && hasMedia(value.content, depth + 1);
}

export function units(kind: string, answer: any): Record<string, number> {
  const usage = get(answer, 'usage');
  const u: Record<string, number> = {};
  if (kind === 'moderations') return u; // free today, and the answer reports no usage
  if (kind === 'embeddings') {
    put(u, 'input_tokens', get(usage, 'prompt_tokens'));
    return u;
  }
  if (kind === 'images') {
    const data = get(answer, 'data');
    if (Array.isArray(data)) u.images = data.length;
    put(u, 'input_tokens', get(usage, 'input_tokens'));
    put(u, 'output_tokens', get(usage, 'output_tokens'));
    put(u, 'input_text_tokens', get(usage, 'input_tokens_details', 'text_tokens'));
    put(u, 'input_image_tokens', get(usage, 'input_tokens_details', 'image_tokens'));
    return u;
  }
  if (kind === 'responses') {
    put(u, 'input_tokens', get(usage, 'input_tokens'));
    put(u, 'output_tokens', get(usage, 'output_tokens'));
    put(u, 'cached_input_tokens', get(usage, 'input_tokens_details', 'cached_tokens'));
    put(u, 'cache_write_input_tokens', get(usage, 'input_tokens_details', 'cache_write_tokens'));
    put(u, 'reasoning_tokens', get(usage, 'output_tokens_details', 'reasoning_tokens'));
    if (!('input_tokens' in u)) {
      // A route of its own may answer in chat completions' words.
      put(u, 'input_tokens', get(usage, 'prompt_tokens'));
      put(u, 'output_tokens', get(usage, 'completion_tokens'));
    }
    return u;
  }
  put(u, 'input_tokens', get(usage, 'prompt_tokens'));
  put(u, 'output_tokens', get(usage, 'completion_tokens'));
  put(u, 'cached_input_tokens', get(usage, 'prompt_tokens_details', 'cached_tokens'));
  put(u, 'cache_write_input_tokens', get(usage, 'prompt_tokens_details', 'cache_write_tokens'));
  put(u, 'reasoning_tokens', get(usage, 'completion_tokens_details', 'reasoning_tokens'));
  return u;
}

/** OpenAI's names for a Vertex call's tokens, turned into the google watcher's (see the Python library's openai.py). */
function asVertex(u: Record<string, number>, total: unknown, textIn: boolean, textOut: boolean): Record<string, number> {
  const out = { ...u };
  const inp = out.input_tokens;
  let output = out.output_tokens;
  const reasoning = out.reasoning_tokens;
  delete out.reasoning_tokens;
  const all = typeof total === 'number' ? total : undefined;
  let thinking: number | undefined;
  if (inp !== undefined && output !== undefined) {
    if (reasoning !== undefined) {
      thinking = reasoning;
      const apart = all !== undefined && all === inp + output + reasoning;
      if (!apart && output >= reasoning) output -= reasoning;
    } else if (all !== undefined && all > inp + output) {
      thinking = all - inp - output;
    }
  }
  if (thinking) out.thinking_tokens = thinking;
  if (output !== undefined) {
    out.output_tokens = output;
    if (textOut) out.output_text_tokens = output;
  }
  if (inp !== undefined && textIn) out.input_text_tokens = inp;
  return out;
}

function settingsOf(body: any, place: Record<string, string>): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  if (body && typeof body === 'object') {
    for (const k of SETTINGS) if (body[k] !== undefined && body[k] !== null) s[k] = body[k];
    const effort = get(body, 'reasoning', 'effort') ?? body.reasoning_effort;
    if (effort !== undefined && effort !== null) s.reasoning_effort = effort;
    if (s.n !== undefined) s.n = numberish(s.n) ?? s.n; // a form sends it as text
  }
  return { ...s, ...place };
}

function record(ex: Exchange, kind: Route, answer: any, errorType: string | null, error?: unknown, message: string | null = null): void {
  const w = where(ex);
  const body = ex.requestJson();
  let requested = text(get(body, 'model')) ?? deployment(ex);
  if (w.provider === VERTEX) requested = vertexModel(requested);
  const settings = settingsOf(body, w.place);
  let model = requested ?? null;
  let u: Record<string, number> = {};
  let requestId: string | null = null;
  if (answer && typeof answer === 'object') {
    let answered = text(get(answer, 'model'));
    if (w.provider === VERTEX) answered = vertexModel(answered);
    if (answered && answered !== model) {
      if (model) settings.requested_model = model;
      model = answered;
    }
    const k = kind || byShape(answer);
    u = units(k, answer);
    if (w.provider === VERTEX) {
      const textIn = !['messages', 'input', 'instructions'].some((k2) => hasMedia(get(body, k2)));
      const modalities = get(body, 'modalities');
      const textOut = !Array.isArray(modalities) || modalities.every((m) => m === 'text');
      u = asVertex(u, get(answer, 'usage', 'total_tokens'), textIn, textOut);
    }
    requestId = text(get(answer, 'id')) ?? null;
  }
  requestId ??= ex.header('x-request-id') ?? ex.header('apim-request-id') ?? null;
  const f = error !== undefined ? failure(error) : null;
  emit(
    recordFor(ex, {
      provider: w.provider,
      model,
      requestId,
      status: f ? f.status : errorType ? 'error' : 'ok',
      errorType: f ? f.errorType : errorType,
      errorMessage: f ? f.errorMessage : errorType ? message : null,
      units: u,
      settings,
    }),
  );
}

export const openaiWatcher: Watcher = {
  name: 'openai',
  accepts(host, path) {
    if (host === 'api.openai.com' || host.endsWith('.api.openai.com')) return true;
    if (host === RUNPOD_HOST) return RUNPOD_ROUTE.test(path);
    if (isAzureHost(host)) return !path.includes('/anthropic/');
    return isVertexHost(host) && path.includes('/endpoints/openapi');
  },
  wantsBody(ex) {
    return route(ex) !== false;
  },
  seen(ex, body) {
    const kind = route(ex);
    if (kind === false) return;
    let answer = body && typeof body === 'object' ? body : {};
    let errorType: string | null = null;
    let message: string | null = null;
    if (typeof answer.error_code === 'string') {
      errorType = asCode(answer.error_code); // a stream that failed
      message = typeof answer.error_message === 'string' ? answer.error_message : null;
    }
    if (!ex.ok) {
      errorType = firstCode(get(answer, 'error', 'code'), get(answer, 'error', 'type')) ?? `http_${ex.status}`;
      message = httpMessage(ex, body);
      answer = {};
    }
    record(ex, kind, answer, errorType, undefined, message);
  },
  failed(ex) {
    const kind = route(ex);
    if (kind === false) return;
    record(ex, kind ?? 'responses', null, null, ex.error);
  },
};
