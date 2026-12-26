// One request to a provider and the answer to it, as the hooks see them, whichever layer saw it (the fetch
// wrapper, undici's channels, node:http's channels). The providers' watchers read these; they never see the
// app's own objects, so nothing they do can change the call.
//
// Answers are read as they arrive and boiled down to what a record needs: a JSON answer is parsed whole (long
// strings, such as base64 images, are cut out first); a stream (server-sent events, AWS event streams) is read
// event by event, and only ids, model names, usage and error codes are kept from it. The rest is dropped as it
// goes: no text of an answer is kept, unless the app asked for content (content.ts).

import { Gatherer, keepsContent, note } from '../content.js';
import type { Context } from '../context.js';
import { asCode, errorMessage } from '../record.js';

export interface Exchange {
  method: string;
  url: URL;
  /** Where the answer came from, when fetch followed redirects to another address. */
  responseUrl?: URL;
  host: string;
  path: string;
  query: URLSearchParams;
  requestHeader(name: string): string | undefined;
  /** The request's JSON body (or a form's text fields), parsed on first use; undefined when not at hand. */
  requestJson(): any;
  status: number; // 0 when no answer came
  header(name: string): string | undefined;
  startedAt: number; // unix seconds when it was sent
  clock: number; // performance.now() when it was sent
  durationS: number; // until the answer was read (or the headers, when it isn't), or the error
  error?: unknown; // why there is no answer
  /** A failed answer's body when it isn't JSON (its first 2,000 characters), for its error message. */
  text?: string;
  ctx: Context; // who the call was for, read when it was sent
  code: string[] | null; // the app's functions that sent it
  /** What came back, when the app keeps content: the answer's body, or a stream's answer put back together. */
  content?: unknown;
  readonly ok: boolean;
}

export interface Watcher {
  readonly name: string;
  accepts(host: string, path: string): boolean;
  /** After the answer's headers: whether its body is wanted (it is then read, beside the app). */
  wantsBody(ex: Exchange): boolean;
  /** The answer, with its body as read (JSON, or a stream's summary), or undefined when not read or not readable. */
  seen(ex: Exchange, body: any): void;
  /** The request got no answer at all: ex.error. */
  failed(ex: Exchange): void;
  /** An answer that is a file of JSON lines: each is given to line() as it comes, then seen(ex, undefined). */
  readsLines?(ex: Exchange): boolean;
  line?(ex: Exchange, value: any): void;
}

// --- request bodies ---------------------------------------------------------------------------------

const BIG = 256 * 1024;
const LONG_STRING = /"(?:[^"\\]){2048,}"/g; // a long string without escapes: base64 media, mostly
// One in base64, alone or as a data: address: media. Not only "without a space": Chinese and Japanese have none.
const LONG_WORD = /"((?:data:[^",\\\s]{0,200},)?[A-Za-z0-9+/_=-]{2048,})"/g;
const MAX_JSON = 32 * 1024 * 1024;

/** JSON text parsed, with long strings cut out first when it's big, so a request with media costs little. */
export function parseJson(text: string): any {
  if (!text || text.length > MAX_JSON) return undefined;
  try {
    if (text.length <= BIG) return JSON.parse(text);
    return JSON.parse(keepsContent() ? text.replace(LONG_WORD, (_all, word) => `"${media(word)}"`) : text.replace(LONG_STRING, '""'));
  } catch {
    return undefined;
  }
}

function media(word: string): string {
  const url = /^data:([\w.+-]+\/[\w.+-]+)?[^,]{0,100},/.exec(word.slice(0, 200));
  return note(url?.[1], ((word.length - (url?.[0].length ?? 0)) * 3) / 4);
}

/** A fetch body or node:http chunks, as JSON or a form's text fields. Never reads a stream. */
export function bodyJson(body: unknown): any {
  try {
    if (body === undefined || body === null) return undefined;
    if (typeof body === 'string') return parseJson(body);
    if (body instanceof URLSearchParams) return Object.fromEntries(body);
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of body.entries()) {
        if (typeof v === 'string') {
          if (v.length < 1000 || keepsContent()) out[k] = v;
        } else if (keepsContent()) out[k] = note(v.type, v.size);
      }
      return out;
    }
    if (body instanceof ArrayBuffer) return parseJson(Buffer.from(body).toString('utf8'));
    if (ArrayBuffer.isView(body)) return parseJson(Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8'));
    if (Array.isArray(body)) return parseJson(Buffer.concat(body as Buffer[]).toString('utf8'));
  } catch {
    // not JSON
  }
  return undefined;
}

// --- answers ------------------------------------------------------------------------------------------

export type BodyKind = 'json' | 'sse' | 'eventstream' | 'lines';

export function bodyKind(contentType: string | undefined): BodyKind {
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('text/event-stream')) return 'sse';
  if (type.includes('vnd.amazon.eventstream')) return 'eventstream';
  return 'json';
}

/** Reads an answer's bytes as they come, and gives what a record needs from it at the end. */
export class BodyReader {
  private parts: Buffer[] = [];
  private size = 0;
  private text = '';
  private binary = Buffer.alloc(0);
  private readonly decoder = new TextDecoder();
  readonly summary: Record<string, any> = {};
  private tooBig = false;
  /** A JSON answer that didn't parse: its first characters (an error page's text says why the call failed). */
  unparsed?: string;

  private readonly gathered = keepsContent() ? new Gatherer() : undefined;

  /** onLine: for kind 'lines', what each line said. */
  constructor(private readonly kind: BodyKind, private readonly onLine?: (value: any) => void, private readonly limit = MAX_JSON) {}

  /** A stream's answer put back together, when the app keeps content. */
  content(): unknown {
    return this.gathered?.answer();
  }

  private event(value: any): void {
    absorb(this.summary, value);
    this.gathered?.see(value);
  }

  private lines(final: boolean): void {
    const lines = this.text.split('\n');
    this.text = final ? '' : lines.pop() ?? '';
    for (const line of lines) if (line.trim()) this.onLine?.(parseJson(line));
  }

  push(chunk: Uint8Array): void {
    try {
      if (this.kind === 'json') {
        if (this.tooBig) return;
        this.size += chunk.byteLength;
        if (this.size > this.limit) {
          this.tooBig = true;
          this.parts = [];
          return;
        }
        this.parts.push(Buffer.from(chunk));
      } else if (this.kind === 'sse' || this.kind === 'lines') {
        this.text += this.decoder.decode(chunk, { stream: true });
        if (this.kind === 'sse') this.sseEvents(false);
        else this.lines(false);
      } else {
        this.binary = this.binary.length ? Buffer.concat([this.binary, Buffer.from(chunk)]) : Buffer.from(chunk);
        this.frames();
      }
    } catch {
      // a broken chunk: what was read so far still counts
    }
  }

  end(): any {
    try {
      if (this.kind === 'json') {
        if (this.tooBig) return undefined;
        const raw = Buffer.concat(this.parts).toString('utf8');
        const value = parseJson(raw);
        if (value === undefined && raw) this.unparsed = raw.slice(0, 2000);
        this.parts = [];
        return value;
      }
      if (this.kind === 'sse') {
        this.text += this.decoder.decode();
        this.sseEvents(true);
      } else if (this.kind === 'lines') {
        this.text += this.decoder.decode();
        this.lines(true);
        return undefined;
      }
    } catch {
      // keep what was read
    }
    return this.summary;
  }

  private sseEvents(final: boolean): void {
    const text = this.text.replace(/\r\n/g, '\n');
    const events = text.split('\n\n');
    this.text = final ? '' : events.pop() ?? '';
    for (const event of events) {
      const data = event
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data || data === '[DONE]') continue;
      this.event(parseJson(data));
    }
  }

  // AWS event stream frames: total length, headers length, prelude CRC, headers, payload, message CRC.
  private frames(): void {
    while (this.binary.length >= 12) {
      const total = this.binary.readUInt32BE(0);
      if (total < 16 || total > 64 * 1024 * 1024) {
        this.binary = Buffer.alloc(0);
        return;
      }
      if (this.binary.length < total) return;
      const headersLength = this.binary.readUInt32BE(4);
      const headers = frameHeaders(this.binary.subarray(12, 12 + headersLength));
      const payload = this.binary.subarray(12 + headersLength, total - 4).toString('utf8');
      this.binary = this.binary.subarray(total);
      if (headers[':message-type'] === 'exception' || headers[':message-type'] === 'error') {
        this.summary.error_code ??= asCode(headers[':exception-type'] ?? headers[':error-code']) ?? 'error';
        this.summary.error_message ??= errorMessage(parseJson(payload)) ?? undefined;
        continue;
      }
      const event = parseJson(payload);
      if (event && typeof event.bytes === 'string') this.event(parseJson(Buffer.from(event.bytes, 'base64').toString('utf8')));
      else this.event(event);
    }
  }
}

function frameHeaders(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < buf.length) {
    const nameLength = buf.readUInt8(i);
    const name = buf.subarray(i + 1, i + 1 + nameLength).toString('utf8');
    i += 1 + nameLength;
    const type = buf.readUInt8(i);
    i += 1;
    if (type === 7) {
      const length = buf.readUInt16BE(i);
      out[name] = buf.subarray(i + 2, i + 2 + length).toString('utf8');
      i += 2 + length;
    } else if (type === 6) {
      i += 2 + buf.readUInt16BE(i);
    } else if (type === 0 || type === 1) {
      // booleans: no value bytes
    } else if (type === 2) i += 1;
    else if (type === 3) i += 2;
    else if (type === 4) i += 4;
    else if (type === 5 || type === 8) i += 8;
    else if (type === 9) i += 16;
    else return out;
  }
  return out;
}

const ID_FIELDS = ['id', 'model', 'responseId', 'modelVersion'];
const USAGE_FIELDS = ['usage', 'usageMetadata', 'amazon-bedrock-invocationMetrics'];
const WRAPPERS = ['response', 'message', 'metadata'];

/**
 * One streamed event folded into the summary of the stream: the answer's id and model, its usage (later counts
 * replace earlier ones, field by field), and an error code when the stream says the call failed. Everything else
 * in the event (the text, the images) is left behind.
 */
export function absorb(summary: Record<string, any>, event: any, depth = 0): void {
  if (!isObject(event) || depth > 3) return;
  for (const field of ID_FIELDS) {
    if (typeof event[field] === 'string' && event[field]) summary[field] = event[field];
  }
  for (const field of USAGE_FIELDS) {
    if (isObject(event[field])) summary[field] = mergeNumbers(isObject(summary[field]) ? summary[field] : {}, event[field]);
  }
  if (depth === 0) {
    const type = event.type;
    let failed = false;
    if (type === 'error') {
      summary.error_code = asCode(event.error?.type) ?? asCode(event.code) ?? asCode(event.error?.code) ?? 'error';
      failed = true;
    } else if (type === 'response.failed') {
      summary.error_code = asCode(event.response?.error?.code) ?? 'failed';
      summary.error_message = errorMessage(event.response?.error?.message) ?? undefined;
    } else if (isObject(event.error) && !summary.error_code) {
      summary.error_code = asCode(event.error.code) ?? asCode(event.error.status) ?? asCode(event.error.type) ?? 'error';
      failed = true;
    }
    if (failed) summary.error_message = errorMessage(event) ?? undefined; // { error: { message } } or { message }
  }
  for (const field of WRAPPERS) absorb(summary, event[field], depth + 1);
}

function mergeNumbers(into: Record<string, any>, from: Record<string, any>): Record<string, any> {
  for (const [k, v] of Object.entries(from)) {
    if (typeof v === 'number' || typeof v === 'string' || Array.isArray(v)) into[k] = v;
    else if (isObject(v)) into[k] = mergeNumbers(isObject(into[k]) ? into[k] : {}, v);
  }
  return into;
}

export function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// --- small readers ------------------------------------------------------------------------------------

/** obj.a.b, undefined when any step is missing. */
export function get(obj: any, ...names: (string | number)[]): any {
  for (const name of names) {
    if (obj === null || obj === undefined || typeof obj !== 'object') return undefined;
    obj = obj[name as any];
  }
  return obj;
}

export function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

/** A number, or a string that is one ("8"): some SDKs send durations as strings. */
export function numberish(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

export function put(units: Record<string, number>, name: string, value: unknown): void {
  const n = num(value);
  if (n !== undefined) units[name] = n;
}

export function headerNumber(ex: Exchange, name: string): number | undefined {
  return numberish(ex.header(name));
}

export function given(value: unknown): boolean {
  return value !== undefined && value !== null;
}

export function seconds(ms: number): number {
  return Math.round(ms) / 1000;
}
