// Google's models on Vertex AI (aiplatform.googleapis.com) and the Gemini API (generativelanguage.googleapis.com),
// whatever sends the request: @google/genai, the Vercel AI SDK's google and google-vertex providers, fetch. Records
// match the Python library's google wrapper:
//
// - generateContent and streamGenerateContent: one "call" record, with the response id and the tokens by kind
//   (text and image, in and out, thinking, cached). Imagen's predict: one record, with the images made.
// - Embeddings (predict on an embedding model, embedContent, batchEmbedContents): one record, with the tokens in
//   when the answer says, else the characters of text sent (a count, never the text), and the number of inputs.
// - Veo (predictLongRunning) runs as a long-running operation: a "start" record when it's sent (its request id is
//   the operation's name), and a "finish" record when a poll (fetchPredictOperation, or a GET of the operation on
//   the Gemini API) returns it done, with the seconds of video made (the requested length times the videos).
//
// Settings that change the price: resolution, length, audio, number of videos or images, image size, aspect ratio,
// thinking budget or level; and the Google Cloud project, which is how Vertex's bill is split. A failed call, or a
// failed or filtered Veo operation, carries the error's message (or the filter's reasons).

import { get, num, numberish, put, type Exchange, type Watcher } from '../http/exchange.js';
import type { Rec } from '../record.js';
import { emit, failure, finishOf, firstCode, httpMessage, recordFor } from './common.js';
import { errorMessage } from '../record.js';

export const VERTEX = 'gcp.vertex_ai';
export const GEMINI = 'gcp.gemini';
const MAX_OPEN = 1000;

const VERTEX_PATH = /\/projects\/([^/]+)\/locations\/([^/]+)\/publishers\/google\/models\/([^/:]+):([A-Za-z]+)$/;
const GEMINI_PATH = /^\/v1[a-z0-9]*\/(?:models|tunedModels)\/([^/:]+):([A-Za-z]+)$/;
const OPERATION_GET = /^\/v1[a-z0-9]*\/(models\/[^/]+\/operations\/[^/]+)$/;
const CALLS = new Set(['generateContent', 'streamGenerateContent', 'predict', 'embedContent', 'batchEmbedContents', 'predictLongRunning', 'fetchPredictOperation']);

interface Route {
  provider: string;
  model: string;
  method: string;
  project?: string;
}

function isVertex(host: string): boolean {
  return host === 'aiplatform.googleapis.com' || host.endsWith('-aiplatform.googleapis.com');
}

function route(ex: Exchange): Route | { poll: string } | null {
  if (isVertex(ex.host)) {
    const m = VERTEX_PATH.exec(ex.path);
    if (!m || ex.method !== 'POST' || !CALLS.has(m[4])) return null;
    return { provider: VERTEX, model: decodeURIComponent(m[3]), method: m[4], project: m[1] };
  }
  if (ex.host === 'generativelanguage.googleapis.com') {
    const op = OPERATION_GET.exec(ex.path);
    if (op && ex.method === 'GET') return { poll: op[1] };
    const m = GEMINI_PATH.exec(ex.path);
    if (!m || ex.method !== 'POST' || !CALLS.has(m[2])) return null;
    return { provider: GEMINI, model: decodeURIComponent(m[1]), method: m[2] };
  }
  return null;
}

function generationSettings(body: any): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  const config = get(body, 'generationConfig') ?? get(body, 'generation_config');
  const thinking = get(config, 'thinkingConfig');
  if (get(thinking, 'thinkingBudget') !== undefined) s.thinking_budget = get(thinking, 'thinkingBudget');
  if (get(thinking, 'thinkingLevel') !== undefined) s.thinking_level = get(thinking, 'thinkingLevel');
  if (get(config, 'imageConfig', 'aspectRatio') !== undefined) s.aspect_ratio = get(config, 'imageConfig', 'aspectRatio');
  if (get(config, 'imageConfig', 'imageSize') !== undefined) s.image_size = get(config, 'imageConfig', 'imageSize');
  return s;
}

function predictSettings(body: any, video: boolean): Record<string, unknown> {
  const p = get(body, 'parameters') ?? {};
  const s: Record<string, unknown> = {};
  if (p.durationSeconds !== undefined) s.duration_seconds = p.durationSeconds;
  if (p.resolution !== undefined) s.resolution = p.resolution;
  if (p.generateAudio !== undefined) s.generate_audio = p.generateAudio;
  if (p.sampleCount !== undefined) s[video ? 'number_of_videos' : 'number_of_images'] = p.sampleCount;
  if (p.aspectRatio !== undefined) s.aspect_ratio = p.aspectRatio;
  if (p.sampleImageSize !== undefined) s.image_size = p.sampleImageSize;
  return s;
}

function addDetails(units: Record<string, number>, side: string, details: unknown): void {
  if (!Array.isArray(details)) return;
  for (const d of details) {
    const modality = get(d, 'modality');
    const count = num(get(d, 'tokenCount'));
    if (typeof modality === 'string' && count !== undefined) {
      const key = `${side}_${modality.toLowerCase()}_tokens`;
      units[key] = (units[key] ?? 0) + count;
    }
  }
}

export function contentUnits(answer: any): Record<string, number> {
  const usage = get(answer, 'usageMetadata');
  const u: Record<string, number> = {};
  put(u, 'input_tokens', get(usage, 'promptTokenCount'));
  put(u, 'output_tokens', get(usage, 'candidatesTokenCount'));
  put(u, 'thinking_tokens', get(usage, 'thoughtsTokenCount'));
  put(u, 'cached_input_tokens', get(usage, 'cachedContentTokenCount'));
  addDetails(u, 'input', get(usage, 'promptTokensDetails'));
  addDetails(u, 'output', get(usage, 'candidatesTokensDetails'));
  return u;
}

/** The characters of text in an embedding request (a count, never the text), and whether it was all text. */
function textSize(value: any, depth = 0): [number, boolean] {
  if (typeof value === 'string') return [value.length, true];
  if (depth > 5 || value === null || value === undefined) return [0, true];
  if (Array.isArray(value)) {
    let n = 0;
    let all = true;
    for (const v of value) {
      const [c, t] = textSize(v, depth + 1);
      n += c;
      all &&= t;
    }
    return [n, all];
  }
  if (typeof value.text === 'string') return [value.text.length, true];
  if (typeof value.content === 'string') return [value.content.length, true];
  for (const key of ['parts', 'content', 'requests', 'instances']) {
    if (value[key] !== undefined && typeof value[key] === 'object') return textSize(value[key], depth + 1);
  }
  return [0, false];
}

function embedUnits(answer: any, body: any): Record<string, number> {
  const u: Record<string, number> = {};
  const predictions = get(answer, 'predictions');
  const embeddings = Array.isArray(predictions)
    ? predictions.map((p: any) => get(p, 'embeddings') ?? p)
    : Array.isArray(get(answer, 'embeddings'))
      ? get(answer, 'embeddings')
      : get(answer, 'embedding')
        ? [get(answer, 'embedding')]
        : [];
  u.inputs = embeddings.length;
  const counts = embeddings.map((e: any) => num(get(e, 'statistics', 'token_count')) ?? num(get(e, 'statistics', 'tokenCount')));
  if (embeddings.length && counts.every((c: number | undefined) => c !== undefined)) u.input_tokens = counts.reduce((a: number, b: number) => a + b, 0);
  put(u, 'input_tokens', get(answer, 'usageMetadata', 'promptTokenCount'));
  const [characters, allText] = textSize(body);
  if (u.input_tokens !== undefined && allText) u.input_text_tokens = u.input_tokens;
  put(u, 'billable_characters', get(answer, 'metadata', 'billableCharacterCount'));
  if (u.input_tokens === undefined && u.billable_characters === undefined) u.input_characters = characters;
  return u;
}

function isEmbedding(answer: any, model: string): boolean {
  const first = get(answer, 'predictions', 0);
  return /embedding/i.test(model) || get(first, 'embeddings') !== undefined;
}

// --- Veo ------------------------------------------------------------------------------------------------

const open = new Map<string, Rec>(); // operation name → its start record

function remember(name: string, start: Rec): void {
  open.set(name, start);
  while (open.size > MAX_OPEN) open.delete(open.keys().next().value as string);
}

function finishOperation(name: string, operation: any, ex: Exchange): void {
  const start = open.get(name);
  if (!start || !get(operation, 'done')) return;
  open.delete(name);
  const response = get(operation, 'response') ?? {};
  const videos = get(response, 'videos') ?? get(response, 'generatedVideos') ?? get(response, 'generateVideoResponse', 'generatedSamples');
  const units: Record<string, number> = {};
  if (Array.isArray(videos)) {
    units.videos = videos.length;
    const length = numberish(start.settings.duration_seconds);
    if (length !== undefined) units.video_seconds = length * videos.length;
  }
  let errorType: string | null = null;
  let message: string | null = null;
  const failed = get(operation, 'error');
  if (failed) {
    errorType = firstCode(get(failed, 'code'), get(failed, 'status')) ?? 'operation_error';
    message = errorMessage(get(failed, 'message'));
  } else if (Array.isArray(videos) && videos.length === 0) {
    const filtered = get(response, 'raiMediaFilteredCount') ?? get(response, 'generateVideoResponse', 'raiMediaFilteredCount');
    errorType = filtered ? 'filtered' : 'no_video';
    const reasons = get(response, 'raiMediaFilteredReasons') ?? get(response, 'generateVideoResponse', 'raiMediaFilteredReasons');
    if (Array.isArray(reasons)) message = errorMessage(reasons.filter((r) => typeof r === 'string').join('; '));
  }
  emit(finishOf(start, { requestId: name, status: errorType ? 'error' : 'ok', errorType, errorMessage: message, units, output: errorType ? undefined : response }));
}

// --- the watcher ----------------------------------------------------------------------------------------

function record(ex: Exchange, r: Route, answer: any, errorType: string | null, error?: unknown, message: string | null = null): void {
  const body = ex.requestJson();
  const f = error !== undefined ? failure(error) : null;
  const status = f ? f.status : errorType ? 'error' : 'ok';
  const why = f ? f.errorMessage : errorType ? message : null;
  const place = r.project ? { gcp_project: r.project } : {};
  if (r.method === 'predictLongRunning') {
    const settings = { ...predictSettings(body, true), ...place };
    const name = typeof get(answer, 'name') === 'string' ? (get(answer, 'name') as string) : null;
    if (!name || f || errorType) {
      emit(recordFor(ex, { provider: r.provider, model: r.model, requestId: name, status, errorType: f ? f.errorType : errorType, errorMessage: why, settings }));
      return;
    }
    const start = recordFor(ex, { provider: r.provider, model: r.model, phase: 'start', requestId: name, settings });
    emit(start);
    remember(name, start);
    if (get(answer, 'done')) finishOperation(name, answer, ex);
    return;
  }
  if (r.method === 'fetchPredictOperation') {
    const name = get(body, 'operationName');
    if (typeof name === 'string' && answer && !f && !errorType) finishOperation(name, answer, ex);
    return; // a failed poll isn't the end of the operation
  }
  let units: Record<string, number> = {};
  let settings: Record<string, unknown>;
  let requestId: string | null = null;
  if (r.method === 'predict') {
    if (answer && isEmbedding(answer, r.model)) units = embedUnits(answer, body);
    else if (answer) {
      const predictions = get(answer, 'predictions');
      if (Array.isArray(predictions)) units.images = predictions.filter((p: any) => get(p, 'bytesBase64Encoded') || get(p, 'gcsUri')).length;
    }
    settings = { ...predictSettings(body, false), ...place };
  } else if (r.method === 'embedContent' || r.method === 'batchEmbedContents') {
    if (answer) units = embedUnits(answer, body);
    settings = { ...place };
  } else {
    if (answer) units = contentUnits(answer);
    settings = { ...generationSettings(body), ...place };
    const traffic = get(answer, 'usageMetadata', 'trafficType');
    if (typeof traffic === 'string') settings.traffic_type = traffic;
    requestId = typeof get(answer, 'responseId') === 'string' ? get(answer, 'responseId') : null;
  }
  emit(recordFor(ex, { provider: r.provider, model: r.model, requestId, status, errorType: f ? f.errorType : errorType, errorMessage: why, units, settings }));
}

export const googleWatcher: Watcher = {
  name: 'google',
  accepts(host, path) {
    if (host === 'generativelanguage.googleapis.com') return true;
    return isVertex(host) && path.includes('/publishers/google/');
  },
  wantsBody(ex) {
    const r = route(ex);
    if (!r) return false;
    if ('poll' in r) return open.has(r.poll);
    return true;
  },
  seen(ex, body) {
    const r = route(ex);
    if (!r) return;
    if ('poll' in r) {
      if (ex.ok && body) finishOperation(r.poll, body, ex);
      return;
    }
    let answer = body && typeof body === 'object' ? body : null;
    let errorType: string | null = answer && typeof answer.error_code === 'string' ? answer.error_code : null;
    let message: string | null = errorType && typeof answer?.error_message === 'string' ? answer.error_message : null;
    if (!ex.ok) {
      errorType = firstCode(get(answer, 'error', 'status'), get(answer, 'error', 'code')) ?? `http_${ex.status}`;
      message = httpMessage(ex, body);
      answer = null;
    } else if (Array.isArray(body)) {
      answer = body[body.length - 1]; // a stream answered as one JSON array: the last part holds the usage
    }
    record(ex, r, answer, errorType, undefined, message);
  },
  failed(ex) {
    const r = route(ex);
    if (!r || 'poll' in r) return;
    if (r.method === 'fetchPredictOperation') return;
    record(ex, r, null, null, ex.error);
  },
};
