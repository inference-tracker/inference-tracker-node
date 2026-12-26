// What was sent and what came back, on each record: only when the app asks for it.
//
//     init(DSN, { content: true })      // or INFERENCE_TRACKER_CONTENT=1
//
// Off by default: then nothing here runs, and a record has no content. On, a record's `input` is what the request
// asked for (its messages, prompt, settings) and `output` the answer, as JSON, with:
//
// - files left out: an image, a video, bytes or text in base64 becomes a note of what it was
//   ("[file left out: image/png, 1200000 bytes]"). An address (https://...) is kept, without a key in its query.
// - headers and keys left out: a header is never read, a field named like a key ("api_key", "password") is
//   "[key left out]", and so is anything that looks like one inside the text.
// - a limit of 64 KB each: the longest texts lose their middle first, with a note of how much was cut.
//
// A record that couldn't be sent is written to the app's log without its content. The Python library's _content.py
// does the same, rule for rule, and the notes are written the way the server writes and reads them.

import { state } from './state.js';

export const LIMIT = 64 * 1024; // bytes of JSON kept of each side
const MAX_DEPTH = 24;
const MAX_ITEMS = 2000; // of one list or object
const MAX_NUMBERS = 64; // a longer list of numbers is an embedding or audio samples: only its length is kept

// Its letters, over several lines when it was wrapped; the words after it stay.
const DATA_URL = /data:([\w.+-]+\/[\w.+-]+)?(?:;[\w=.+-]+)*;base64,([A-Za-z0-9+/_=-]*(?:\r?\n[A-Za-z0-9+/_=-]{40,})*)/g;
const BASE64 = /^[A-Za-z0-9+/_\s-]+={0,2}\s*$/;
const BASE64_FROM = 512; // characters without a space that are still text (a long address, an id) stay
// A field with a key or password in it, whatever its case and separators. Not "max_tokens" or "tokens".
const SECRET_NAME =
  /(?:^|[_-])(?:api[_-]?key|apikey|authorization|password|passwd|secret|secret[_-]?key|access[_-]?key(?:[_-]?id)?|(?:access|refresh|auth|session|bearer|id)[_-]?token|private[_-]?key|credentials?|client[_-]?secret|cookie)$/i;
const HEADERS = /^(?:extra_|default_|request_|http_)?headers$/i;
// Keys by their shape, wherever they are in a text: OpenAI's and Anthropic's, Google's, AWS's, GitHub's, Slack's, a
// bearer token, a private key.
const SECRET_TEXT =
  /\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{20,}|\bAIza[A-Za-z0-9_-]{35}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{40,}|\bxox[abeprs]-[A-Za-z0-9-]{10,}|\bBearer\s+[A-Za-z0-9._~+/=-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
// A parameter of an address that's a key. A signature stays: it opens that one file, and without it nothing shows it.
const KEY_IN_ADDRESS = /([?&](?:api[-_]?key|key|(?:access|auth|bearer)[-_]?token|token|client[-_]?secret|secret|password)=)[^&\s"'<>]{6,}/gi;
export const REMOVED = '[key left out]';

/** Whether the app asked for content. */
export function keepsContent(): boolean {
  return state().content === true;
}

/**
 * `value` as JSON that fits the limit, without files, headers or keys. Undefined for nothing, and when it can't be
 * read: content never gets in the way of the record.
 */
export function keep(value: unknown): unknown {
  try {
    const kept = plain(value, 0, new Set());
    if (kept === undefined || kept === null || kept === '' || (typeof kept === 'object' && Object.keys(kept).length === 0)) return undefined;
    return fit(kept);
  } catch {
    return undefined;
  }
}

/** Bytes of JSON. */
export function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '');
}

function plain(value: any, depth: number, above: Set<object>): unknown {
  if (value === undefined || value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return words(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'object') return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return note(undefined, value.byteLength);
  if (typeof Blob !== 'undefined' && value instanceof Blob) return note(value.type, value.size);
  if (depth > MAX_DEPTH || above.has(value)) return '[...]';
  above.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_NUMBERS && value.slice(0, MAX_NUMBERS).every((v) => typeof v === 'number')) return `[${value.length} numbers left out]`;
      const kept = value.slice(0, MAX_ITEMS).map((v) => plain(v, depth + 1, above) ?? null);
      return value.length > MAX_ITEMS ? [...kept, `[${value.length - MAX_ITEMS} items left out]`] : kept;
    }
    if (typeof value.toJSON === 'function') return plain(value.toJSON(), depth + 1, above);
    return fields(value, depth, above);
  } finally {
    above.delete(value);
  }
}

function fields(value: Record<string, any>, depth: number, above: Set<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const name of Object.keys(value)) {
    const v = value[name];
    if (v === undefined || v === null || HEADERS.test(name)) continue;
    if (n++ === MAX_ITEMS) break;
    // base64 next to what it is: { type: "base64", media_type: "image/png", data: "..." }, { mimeType, data }
    if (typeof v === 'string' && ['data', 'b64_json', 'bytesBase64Encoded', 'blob'].includes(name)) {
      const kind = value.media_type ?? value.mime_type ?? value.mimeType ?? value.format;
      const noted = /^\[file left out: unknown type, (\d+) bytes\]$/.exec(v); // cut out while the body was parsed (see parseJson)
      if (noted && typeof kind === 'string') out[name] = note(kind, Number(noted[1]));
      else if (v.length > 64 && BASE64.test(v)) out[name] = note(kind, (v.length * 3) / 4);
      else out[name] = words(v);
      continue;
    }
    const kept = typeof v === 'string' && SECRET_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2')) ? REMOVED : plain(v, depth + 1, above);
    if (kept !== undefined) out[name] = kept;
  }
  return out;
}

function words(value: string): string {
  const start = value.slice(0, BASE64_FROM);
  // Wrapped base64 has long lines: a list of short words, one a line, is a text.
  if (value.length >= BASE64_FROM && !start.includes(' ') && !start.slice(0, 40).includes('\n') && BASE64.test(value)) return note(undefined, (value.length * 3) / 4);
  let text = value;
  if (text.includes('base64,')) text = text.replace(DATA_URL, (_all, kind, data) => note(kind, (data.length * 3) / 4));
  if (text.includes('://')) text = text.replace(KEY_IN_ADDRESS, `$1${REMOVED}`);
  return text.replace(SECRET_TEXT, REMOVED);
}

/** What stands where a file was. */
export function note(kind: unknown, bytes: number): string {
  return `[file left out: ${typeof kind === 'string' && kind ? kind : 'unknown type'}, ${Math.round(bytes)} bytes]`;
}

/** Under the limit: the longest texts are cut first, then harder; a list of many small things loses its middle. */
function fit(value: unknown): unknown {
  if (size(value) <= LIMIT) return value;
  for (const longest of [16_000, 4_000, 1_000, 250]) {
    const shorter = shorten(value, longest);
    if (size(shorter) <= LIMIT) return shorter;
  }
  value = shorten(value, 250);
  for (const most of [200, 50, 10]) {
    const thinner = thin(value, most);
    if (size(thinner) <= LIMIT) return thinner;
  }
  return cut(JSON.stringify(thin(value, 10)), LIMIT / 4); // at most 4 bytes a character
}

/** The beginning and the end, with how much was between them. */
export function cut(text: string, length: number): string {
  if (text.length <= length) return text;
  const half = Math.floor(length / 2);
  const end = /[\uD800-\uDBFF]/.test(text[half - 1]) ? half - 1 : half; // never half of a character
  const start = /[\uDC00-\uDFFF]/.test(text[text.length - half]) ? text.length - half + 1 : text.length - half;
  return `${text.slice(0, end)}\n[${start - end} characters left out]\n${text.slice(start)}`;
}

function shorten(value: unknown, longest: number): unknown {
  if (typeof value === 'string') return cut(value, longest);
  if (Array.isArray(value)) return value.map((v) => shorten(v, longest));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shorten(v, longest)]));
  return value;
}

function thin(value: unknown, most: number): unknown {
  if (Array.isArray(value)) {
    let list = value;
    if (list.length > most) {
      const first = Math.floor(most / 4); // the start says what was asked, the end what it came to
      list = [...list.slice(0, first), `[${list.length - most} items left out]`, ...list.slice(first - most)];
    }
    return list.map((v) => thin(v, most));
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, most * 2).map(([k, v]) => [k, thin(v, most)]));
  return value;
}

// --- what an answer says ----------------------------------------------------------------------------------

// Parts of an answer that are on the record already, or say nothing about what came back.
const NOT_OUTPUT = new Set([
  'id', 'model', 'usage', 'object', 'created', 'created_at', 'completed_at', 'system_fingerprint', 'service_tier',
  'responseId', 'usageMetadata', 'modelVersion', 'createTime', 'amazon-bedrock-invocationMetrics', 'metrics', 'request_id',
]);

/** What came back, from an answer's body: the content, without the ids and counts the record has already. */
export function answered(body: any): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  if (Array.isArray(body.output) && body.object === 'response') return body.output; // OpenAI repeats the whole request around it
  if (body.type === 'message' && Array.isArray(body.content)) return { content: body.content, stop_reason: body.stop_reason }; // Anthropic's
  return Object.fromEntries(Object.entries(body).filter(([name]) => !NOT_OUTPUT.has(name)));
}

const MAX_GATHERED = 4 * LIMIT; // characters of a stream's text kept while it runs

/** A stream's answer put back together from its events, in the shape the same call gives without streaming. */
export class Gatherer {
  private whole: unknown; // an event that carries the whole answer (OpenAI's response.completed)
  private readonly blocks = new Map<number, Record<string, any>>(); // Anthropic's and Bedrock's content blocks
  private readonly choices = new Map<number, { content: string[]; tools: Map<number, { name: string | null; arguments: string[] }>; finish_reason?: string }>();
  private readonly parts: Record<string, any>[] = []; // Gemini's
  private stop: string | undefined;
  private length = 0;

  see(event: any): void {
    if (!event || typeof event !== 'object') return;
    if (Array.isArray(event.response?.output) && event.response.output.length) this.whole = event.response.output;
    if (Array.isArray(event.choices)) for (const c of event.choices) this.choice(c);
    if (Array.isArray(event.candidates)) this.candidate(event.candidates[0]);
    const index = typeof event.index === 'number' ? event.index : event.contentBlockIndex;
    if (typeof index === 'number') this.block(index, event);
    this.stop = event.delta?.stop_reason ?? event.stopReason ?? this.stop;
  }

  private room(text: unknown): text is string {
    if (typeof text !== 'string' || this.length > MAX_GATHERED) return false;
    this.length += text.length;
    return true;
  }

  private block(index: number, event: any): void {
    const block: Record<string, any> = this.blocks.get(index) ?? { ...(event.content_block ?? event.start?.toolUse ?? { type: 'text' }), parts: {} };
    this.blocks.set(index, block);
    const d = event.delta;
    if (!d) return;
    const found: [string, unknown][] = [['text', d.text], ['thinking', d.thinking ?? d.reasoningContent?.text], ['input', d.partial_json ?? d.toolUse?.input]];
    for (const [name, text] of found) if (this.room(text)) (block.parts[name] ??= []).push(text);
  }

  private choice(c: any): void {
    const index = typeof c?.index === 'number' ? c.index : 0;
    let so = this.choices.get(index);
    if (!so) this.choices.set(index, (so = { content: [], tools: new Map() }));
    if (this.room(c?.delta?.content)) so.content.push(c.delta.content);
    for (const part of Array.isArray(c?.delta?.tool_calls) ? c.delta.tool_calls : []) {
      const at = part.index ?? 0;
      const tool = so.tools.get(at) ?? { name: null, arguments: [] };
      so.tools.set(at, tool);
      tool.name = part.function?.name ?? tool.name;
      if (this.room(part.function?.arguments)) tool.arguments.push(part.function.arguments);
    }
    if (c?.finish_reason) so.finish_reason = c.finish_reason;
  }

  private candidate(c: any): void {
    for (const part of Array.isArray(c?.content?.parts) ? c.content.parts : []) {
      const last = this.parts[this.parts.length - 1];
      if (typeof part?.text === 'string') {
        if (!this.room(part.text)) continue;
        if (last && typeof last.text === 'string' && !!last.thought === !!part.thought) last.text += part.text;
        else this.parts.push({ ...part });
      } else if (part && this.parts.length < 200) this.parts.push(part.inlineData ? { inlineData: { ...part.inlineData, data: note(part.inlineData.mimeType, ((part.inlineData.data?.length ?? 0) * 3) / 4) } } : part);
    }
    this.stop = c?.finishReason ?? this.stop;
  }

  answer(): unknown {
    if (this.whole) return this.whole;
    if (this.choices.size) {
      const choices = [...this.choices].sort(([a], [b]) => a - b).map(([index, c]) => ({
        index,
        content: c.content.join('') || undefined,
        tool_calls: c.tools.size ? [...c.tools.values()].map((t) => ({ name: t.name, arguments: t.arguments.join('') })) : undefined,
        finish_reason: c.finish_reason,
      }));
      return { choices };
    }
    if (this.parts.length) return { candidates: [{ content: { role: 'model', parts: this.parts }, finishReason: this.stop }] };
    if (this.blocks.size) {
      const content = [...this.blocks].sort(([a], [b]) => a - b).map(([, { parts, ...block }]) => {
        for (const [name, texts] of Object.entries(parts as Record<string, string[]>)) block[name] = texts.join('');
        return block;
      });
      return { content, stop_reason: this.stop };
    }
    return undefined;
  }
}
