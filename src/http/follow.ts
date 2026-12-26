// Following one request to a provider, from whichever layer sees it: the request goes out, the answer's headers
// come, its body is read beside the app (when the provider's watcher wants it), and the watcher records the call.
// Every step is guarded: a problem here is logged and the request goes on as if nothing happened.

import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { activeHere } from '../client.js';
import * as code from '../code.js';
import { current, type Context } from '../context.js';
import { answered, keepsContent } from '../content.js';
import * as log from '../log.js';
import { BodyReader, bodyJson, bodyKind, seconds, type Exchange, type Watcher } from './exchange.js';

const watchers: Watcher[] = [];

export function addWatcher(watcher: Watcher): void {
  if (!watchers.some((w) => w.name === watcher.name)) watchers.push(watcher);
}

export function watcherFor(host: string, path: string): Watcher | undefined {
  for (const w of watchers) {
    try {
      if (w.accepts(host, path)) return w;
    } catch {
      // a broken watcher sees nothing
    }
  }
  return undefined;
}

const REQUEST_BODY_LIMIT = 32 * 1024 * 1024;

export interface Start {
  method: string;
  url: URL;
  requestHeader(name: string): string | undefined;
  body?: unknown; // a fetch body, or undefined when the chunks come later (addRequestChunk)
  ctx?: Context;
  code?: string[] | null; // read by the layer that saw the app's stack, when it isn't this one
}

/** A Follow for a request to a provider this library knows, or null (nothing is done for any other request). */
export function follow(start: Start): Follow | null {
  try {
    const host = start.url.hostname.toLowerCase();
    const watcher = watcherFor(host, start.url.pathname);
    if (!watcher) return null;
    const ctx = start.ctx ?? current();
    if (!activeHere(ctx.project)) return null;
    return new Follow(watcher, start, ctx);
  } catch (error) {
    log.warn('could not follow a request', error);
    return null;
  }
}

export class Follow {
  readonly ex: Exchange & { status: number; durationS: number; error?: unknown };
  private body: unknown;
  private chunks: Buffer[] | null = null;
  private chunkSize = 0;
  private parsed: { value: any } | null = null;
  private responseHeader: (name: string) => string | undefined = () => undefined;
  private reader: BodyReader | null = null;
  private decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
  private answered = false;
  private done = false;
  wanted = false;

  constructor(private readonly watcher: Watcher, start: Start, ctx: Context) {
    this.body = start.body;
    const self = this;
    const url = start.url;
    this.ex = {
      method: (start.method || 'GET').toUpperCase(),
      url,
      host: url.hostname.toLowerCase(),
      path: url.pathname,
      query: url.searchParams,
      requestHeader: (name) => {
        try {
          return start.requestHeader(name.toLowerCase()) ?? undefined;
        } catch {
          return undefined;
        }
      },
      requestJson: () => self.requestJson(),
      status: 0,
      header: (name) => {
        try {
          return self.responseHeader(name.toLowerCase()) ?? undefined;
        } catch {
          return undefined;
        }
      },
      startedAt: Date.now() / 1000,
      clock: performance.now(),
      durationS: 0,
      ctx,
      code: start.code !== undefined ? start.code : code.functions(),
      get ok() {
        return this.status >= 200 && this.status < 300;
      },
    };
  }

  /** Request body bytes as they're written (node:http, undici's channels), up to a limit. */
  addRequestChunk(chunk: unknown): void {
    try {
      if (this.chunkSize > REQUEST_BODY_LIMIT || chunk === undefined || chunk === null) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : ArrayBuffer.isView(chunk) ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : null;
      if (!buf) return;
      this.chunks ??= [];
      this.chunks.push(Buffer.from(buf)); // copied: the caller may reuse its buffer
      this.chunkSize += buf.byteLength;
    } catch {
      // the body stays unknown
    }
  }

  private requestJson(): any {
    if (this.parsed) return this.parsed.value;
    let value: any;
    try {
      value = this.chunks && this.chunkSize <= REQUEST_BODY_LIMIT ? bodyJson(this.chunks) : bodyJson(this.body);
    } catch {
      value = undefined;
    }
    this.parsed = { value };
    this.chunks = null;
    this.body = undefined;
    return value;
  }

  /** The answer's headers came. Returns whether its body is wanted. */
  answer(status: number, header: (name: string) => string | undefined): boolean {
    if (this.answered) return this.wanted;
    this.answered = true;
    try {
      this.ex.status = status;
      this.responseHeader = header;
      this.ex.durationS = seconds(performance.now() - this.ex.clock);
      this.wanted = this.watcher.wantsBody(this.ex);
      if (!this.wanted) this.finish(undefined);
      else if (this.ex.ok && this.watcher.readsLines?.(this.ex)) this.reader = new BodyReader('lines', (value) => this.watcher.line?.(this.ex, value));
      else this.reader = new BodyReader(bodyKind(this.ex.header('content-type')));
    } catch (error) {
      log.warn('could not read an answer', error);
      this.wanted = false;
      this.finish(undefined);
    }
    return this.wanted;
  }

  /** Bytes of the answer as the app gets them (already decompressed). */
  chunk(chunk: Uint8Array): void {
    if (this.done || !this.reader) return;
    this.reader.push(chunk);
  }

  /** Bytes of the answer as they came off the wire: decompressed here first when the answer is compressed. */
  rawChunk(chunk: Uint8Array): void {
    if (this.done || !this.reader) return;
    try {
      if (!this.decoder) {
        const encoding = (this.ex.header('content-encoding') ?? '').toLowerCase().trim();
        if (!encoding || encoding === 'identity') return this.reader.push(chunk);
        const made = encoding === 'gzip' || encoding === 'x-gzip'
          ? zlib.createGunzip()
          : encoding === 'deflate'
            ? zlib.createInflate()
            : encoding === 'br'
              ? zlib.createBrotliDecompress()
              : null;
        if (!made) {
          this.reader = null; // an encoding not read here: the call is recorded without its body
          return;
        }
        made.on('data', (data: Buffer) => this.reader?.push(data));
        made.on('error', () => this.end());
        made.on('end', () => this.end());
        this.decoder = made;
      }
      this.decoder.write(chunk);
    } catch {
      this.reader = null;
    }
  }

  /** The raw answer ended (or was cut off). */
  rawEnd(): void {
    if (this.done) return;
    if (this.decoder) {
      try {
        this.decoder.end();
        return; // its 'end' finishes
      } catch {
        // fall through
      }
    }
    this.end();
  }

  /** The answer ended (or was cut off): what was read of it goes to the watcher. */
  end(): void {
    if (this.done) return;
    let body: unknown;
    try {
      body = this.reader ? this.reader.end() : undefined;
      if (body === undefined && !this.ex.ok && this.reader?.unparsed) this.ex.text = this.reader.unparsed;
      if (this.ex.ok && keepsContent()) this.ex.content = this.reader?.content() ?? answered(body);
    } catch {
      body = undefined;
    }
    this.reader = null;
    this.ex.durationS = seconds(performance.now() - this.ex.clock);
    this.finish(body);
  }

  /** The answer's body can't be read where this request was seen: recorded with what the headers say. */
  noBody(): void {
    this.reader = null;
    this.end();
  }

  /** The request got no answer at all. */
  fail(error: unknown): void {
    if (this.done) return;
    if (this.answered) return this.end(); // an answer cut off: what came of it counts
    this.done = true;
    try {
      this.ex.error = error;
      this.ex.durationS = seconds(performance.now() - this.ex.clock);
      this.watcher.failed(this.ex);
    } catch (e) {
      log.warn('tracking a failed request failed', e);
    }
  }

  private finish(body: unknown): void {
    if (this.done) return;
    this.done = true;
    try {
      this.watcher.seen(this.ex, body);
    } catch (error) {
      log.warn(`tracking a ${this.watcher.name} call failed`, error);
    }
  }
}
