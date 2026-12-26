// Collects records in memory and sends them to the ingest endpoint in batches, the way the Python library does.
//
// Two ways to run:
// - background: true (default): a timer sends every few seconds, or as soon as a batch is full. The timer is
//   unref'd, so it never keeps the process alive. For processes that keep running between requests.
// - background: false: no timer; records go out only on flush(). For runtimes that freeze the process once the
//   response is sent (Cloud Run with request-based billing, Lambda, Vercel functions), where a timer can't be
//   relied on.
//
// flush() runs in the app's time, so it is short: one try per batch, for at most flushTimeout seconds (1 by
// default), and no waiting on a busy server (429, Retry-After, backoff): what isn't through stays queued for the
// next flush. After a flush that didn't get everything through, flushes are skipped for flushPause seconds (60 by
// default), so a slow or down server costs one request a minute, not every request. The background timer and
// shutdown() keep retrying with growing waits.
//
// Failures never reach the app. Every record ends up either delivered or in the log:
// - A busy or broken server (429, 5xx, no answer) is retried. A batch that still isn't through when time runs
//   out stays at the front of the queue, and is written once to the log as JSON lines (inference_tracker.unsent).
// - A refused batch (any other 4xx) won't be accepted on a retry: it is logged and dropped.
// - When the queue is full, the oldest record is logged and dropped.
// Every batch tells the server how many records weren't delivered since the last one that got through (lost).
// Each record has its own id, so a record sent twice is stored once.
//
// Where the host keeps a function going until it's told the work is done (Vercel, see waiter() in web.ts), each
// record is sent that way, with either setting.

import { gzipSync } from 'node:zlib';
import { size } from './content.js';
import * as log from './log.js';
import { toWire, type Rec } from './record.js';
import { state } from './state.js';
import { SDK_NAME, VERSION } from './version.js';
import { waiter } from './web.js';

const MAX_BATCH_CONTENT = 4 * 1024 * 1024; // bytes of content in one batch: the server takes 5 MB
const MAX_HELD_CONTENT = 32 * 1024 * 1024; // bytes of content waiting; past it, records wait without theirs
const MAX_OUTPUTS = 1000;
const SOON = 20; // ms: calls that end together go in one batch

export interface SenderOptions {
  background?: boolean;
  batchSize?: number;
  /** Seconds between background sends. */
  flushInterval?: number;
  maxQueue?: number;
  /** Seconds the background and shutdown sends keep retrying a batch. */
  retryFor?: number;
  /** Seconds one request to the ingest server may take. */
  requestTimeout?: number;
  firstRetryDelay?: number;
  /** Seconds flush() may take. */
  flushTimeout?: number;
  /** Seconds flushes are skipped after one that didn't get everything through. */
  flushPause?: number;
  /** For tests: sends one batch. */
  post?: Post;
}

export type Outcome = 'sent' | 'retry' | 'rejected';
export interface PostResult {
  outcome: Outcome;
  status?: number;
  retryAfter?: number; // seconds
}
export type Post = (url: string, key: string, body: object, timeoutS: number) => Promise<PostResult>;

type Wire = Record<string, unknown> & { id: string };
type Mode = 'flush' | 'background' | 'shutdown';

export class Client {
  readonly url: string;
  readonly key: string;
  readonly environment: string | null;
  readonly repo: string | null;
  readonly service: string | null;
  readonly project: string; // "" for the default project
  readonly flushTimeout: number;
  readonly outputsUrl: string;
  readonly background: boolean;
  private readonly o: Required<Omit<SenderOptions, 'post' | 'background'>>;
  private readonly post: Post;
  private queue: Wire[] = [];
  private outputs: object[] = [];
  private sizes = new Map<string, number>(); // bytes of content of each waiting record that has some
  private logged = new Set<string>();
  private waiting = false; // the host was asked to wait for the next send
  private pausedUntil = 0;
  private timer: NodeJS.Timeout | null = null;
  private sending: Promise<boolean> | null = null; // the send in progress, background or flush
  private stopped = false;
  lost = 0;

  constructor(
    init: { url: string; key: string; environment?: string | null; repo?: string | null; service?: string | null; project?: string },
    options: SenderOptions = {},
  ) {
    this.url = init.url;
    this.key = init.key;
    this.environment = init.environment ?? null;
    this.repo = init.repo ?? null;
    this.service = init.service ?? null;
    this.project = init.project ?? '';
    this.o = {
      batchSize: options.batchSize ?? 100,
      flushInterval: options.flushInterval ?? 5,
      maxQueue: options.maxQueue ?? 10_000,
      retryFor: options.retryFor ?? 60,
      requestTimeout: options.requestTimeout ?? 10,
      firstRetryDelay: options.firstRetryDelay ?? 1,
      flushTimeout: options.flushTimeout ?? 1,
      flushPause: options.flushPause ?? 60,
    };
    this.flushTimeout = this.o.flushTimeout;
    this.outputsUrl = new URL('outputs', init.url).href; // /api/ingest's neighbour
    this.background = options.background !== false;
    this.post = options.post ?? post;
    if (this.background) {
      this.timer = setInterval(() => this.kick(), this.o.flushInterval * 1000);
      this.timer.unref?.();
    }
  }

  // --- adding --------------------------------------------------------------------------------

  record(r: Rec): void {
    try {
      const wire = toWire(r) as Wire;
      this.hold(wire);
      this.queue.push(wire);
      if (this.queue.length > this.o.maxQueue) this.drop(this.queue.splice(0, this.queue.length - this.o.maxQueue));
      if (this.timer !== null && this.queue.length >= this.o.batchSize) setImmediate(() => this.kick());
      this.askToWait();
    } catch (error) {
      log.warn('could not queue a record', error);
    }
  }

  /** Queues something a run made (see output.ts). */
  output(body: object): void {
    this.outputs.push(body);
    if (this.outputs.length > MAX_OUTPUTS) {
      this.outputs.shift();
      log.warnOnce('outputs-full', "too many outputs waiting; the oldest aren't sent");
    }
    this.askToWait();
  }

  pending(): number {
    return this.queue.length + this.outputs.length;
  }

  /** Counts a record's content, and leaves it out when too much is waiting already. */
  private hold(wire: Wire): void {
    if (wire.input === undefined && wire.output === undefined) return;
    const bytes = size([wire.input, wire.output]);
    let held = bytes;
    for (const n of this.sizes.values()) held += n;
    if (held > MAX_HELD_CONTENT) {
      delete wire.input;
      delete wire.output;
    } else this.sizes.set(wire.id, bytes);
  }

  /** On a host that freezes the process after the answer: asks it to wait until what's queued is sent. */
  private askToWait(): void {
    if (this.waiting) return;
    const waitUntil = waiter();
    if (!waitUntil) return;
    this.waiting = true;
    waitUntil(
      new Promise((resolve) => setTimeout(resolve, SOON)).then(() => {
        this.waiting = false;
        return this.flush(5);
      }),
    );
  }

  paused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  // --- sending -------------------------------------------------------------------------------

  /** A background send, unless one is already going. */
  private kick(): void {
    if (this.sending || this.stopped || this.pending() === 0) return;
    const run = this.drain(Date.now() + this.o.retryFor * 1000, 'background')
      .catch((error) => {
        log.warn('background send failed', error);
        return false;
      })
      .finally(() => {
        if (this.sending === run) this.sending = null;
      });
    this.sending = run;
  }

  /**
   * Sends what's waiting, in the app's time: one try per batch, for at most `timeoutS` seconds (flushTimeout when
   * left out), never waiting on a busy server. True when nothing is left. Never throws.
   */
  async flush(timeoutS?: number): Promise<boolean> {
    try {
      if (this.paused()) return this.pending() === 0;
      const deadline = Date.now() + (timeoutS ?? this.o.flushTimeout) * 1000;
      if (this.sending) await raceUntil(this.sending, deadline); // a batch on its way is part of this flush
      if (this.sending) return false;
      const run = this.drain(deadline, 'flush');
      this.sending = run;
      let done = false;
      try {
        done = await run;
      } finally {
        if (this.sending === run) this.sending = null;
      }
      if (!done) this.pausedUntil = Date.now() + this.o.flushPause * 1000;
      return done;
    } catch (error) {
      log.warn('flush failed', error);
      return false;
    }
  }

  /**
   * Sends what's left, retrying for up to `timeoutS` seconds, and keeps going afterwards (for when the event loop
   * runs dry: the app may still have more to do after that). True when nothing is left.
   */
  async drainNow(timeoutS = 5): Promise<boolean> {
    const deadline = Date.now() + timeoutS * 1000;
    try {
      if (this.sending) await raceUntil(this.sending, deadline);
      if (this.sending || this.stopped) return this.pending() === 0;
      const run = this.drain(deadline, 'shutdown');
      this.sending = run;
      try {
        return await run;
      } finally {
        if (this.sending === run) this.sending = null;
      }
    } catch (error) {
      log.warn('sending when the app went idle failed', error);
      return false;
    }
  }

  /** Stops the timer and sends what's left, retrying for up to `timeoutS` seconds. */
  async shutdown(timeoutS = 5): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const deadline = Date.now() + timeoutS * 1000;
    try {
      if (this.sending) await raceUntil(this.sending, deadline);
      await this.drain(deadline, 'shutdown');
    } catch (error) {
      log.warn('sending at shutdown failed', error);
    }
  }

  private async drain(deadline: number, mode: Mode): Promise<boolean> {
    for (;;) {
      if (Date.now() >= deadline) return this.pending() === 0;
      const batch = this.take();
      if (batch.length === 0) return this.sendOutputs(deadline, mode);
      if (!(await this.send(batch, deadline, mode))) {
        this.logUnsent(batch); // once per record, and kept at the front for the next try
        this.putBack(batch);
        return false;
      }
    }
  }

  /** The next batch: fewer records when they carry a lot of content. */
  private take(): Wire[] {
    let n = 0;
    let bytes = 0;
    while (n < this.o.batchSize && n < this.queue.length) {
      bytes += this.sizes.get(this.queue[n].id) ?? 0;
      if (n > 0 && bytes > MAX_BATCH_CONTENT) break;
      n += 1;
    }
    return this.queue.splice(0, n);
  }

  /** The outputs waiting, one request each. True when none is left. */
  private async sendOutputs(deadline: number, mode: Mode): Promise<boolean> {
    let delay = this.o.firstRetryDelay;
    while (this.outputs.length) {
      const left = (deadline - Date.now()) / 1000;
      if (left <= 0) return false;
      const body = this.outputs[0];
      const result = await this.post(this.outputsUrl, this.key, body, Math.max(0.05, Math.min(this.o.requestTimeout, left))).catch((): PostResult => ({ outcome: 'retry' }));
      if (result.outcome !== 'retry') {
        if (this.outputs[0] === body) this.outputs.shift();
        if (result.outcome === 'rejected') log.warn(`an output was refused (HTTP ${result.status})`);
        continue;
      }
      if (!(await this.wait(result, delay, deadline, mode))) return false;
      delay = Math.min(delay * 2, 30);
    }
    return true;
  }

  /** Waits before the next try. False when there isn't one: in a flush, out of time, or shutting down. */
  private async wait(result: PostResult, delay: number, deadline: number, mode: Mode): Promise<boolean> {
    if (mode === 'flush') return false; // in the app's time: never wait on a busy server
    const wait = result.retryAfter ?? delay * (1 + Math.random() * 0.5);
    if (wait * 1000 > deadline - Date.now()) return false;
    if (mode === 'background' && this.stopped) return false;
    await sleep(wait * 1000);
    return !(mode === 'background' && this.stopped); // shutting down: shutdown() sends it
  }

  private async send(batch: Wire[], deadline: number, mode: Mode): Promise<boolean> {
    let delay = this.o.firstRetryDelay;
    for (;;) {
      const lost = this.lost;
      const body: Record<string, unknown> = {
        sdk: { name: SDK_NAME, version: VERSION },
        app: '',
        environment: this.environment,
        lost,
        records: batch,
      };
      if (this.repo) body.repo = this.repo;
      if (this.service) body.service = this.service;
      const left = (deadline - Date.now()) / 1000;
      let result: PostResult;
      try {
        result = await this.post(this.url, this.key, body, Math.max(0.05, Math.min(this.o.requestTimeout, left)));
      } catch {
        result = { outcome: 'retry' };
      }
      if (result.outcome === 'sent') {
        this.lost -= lost;
        this.forget(batch);
        this.pausedUntil = 0; // the server is back: flushes try again
        return true;
      }
      if (result.outcome === 'rejected') {
        log.warn(`ingest refused a batch of ${batch.length} records (HTTP ${result.status})`);
        this.logUnsent(batch);
        this.lost += batch.length;
        this.forget(batch);
        return true;
      }
      if (!(await this.wait(result, delay, deadline, mode))) return false;
      delay = Math.min(delay * 2, 30);
    }
  }

  private putBack(batch: Wire[]): void {
    this.queue.unshift(...batch);
    if (this.queue.length > this.o.maxQueue) this.drop(this.queue.splice(0, this.queue.length - this.o.maxQueue));
  }

  /** Records leaving memory without being sent: logged so they can be recovered, and counted. */
  private drop(wires: Wire[]): void {
    if (!wires.length) return;
    this.logUnsent(wires);
    this.lost += wires.length;
    this.forget(wires);
  }

  private forget(wires: Wire[]): void {
    for (const w of wires) {
      this.logged.delete(w.id);
      this.sizes.delete(w.id);
    }
  }

  private logUnsent(wires: Wire[]): void {
    for (const w of wires) {
      if (this.logged.has(w.id)) continue;
      this.logged.add(w.id);
      const { input: _input, output: _output, ...rest } = w; // content never goes to the log
      log.unsent(rest);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function raceUntil(p: Promise<unknown>, deadline: number): Promise<void> {
  const ms = deadline - Date.now();
  if (ms <= 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    p.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** One POST of a batch (gzipped) or an output (/api/outputs reads plain JSON), with the fetch init() found (never the app's wrapped one), and what it means. */
export const post: Post = async (url, key, body, timeoutS) => {
  const s = state();
  const send = s.originalFetch ?? globalThis.fetch;
  try {
    const data = Buffer.from(JSON.stringify(body));
    const zipped = 'records' in body;
    const response = await s.bypass.run({ own: true }, () =>
      send(url, {
        method: 'POST',
        body: zipped ? gzipSync(data) : data,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(zipped && { 'Content-Encoding': 'gzip' }) },
        signal: AbortSignal.timeout(Math.max(1, Math.round(timeoutS * 1000))),
      }),
    );
    void response.body?.cancel().catch(() => undefined);
    if (response.ok) return { outcome: 'sent', status: response.status };
    // 429 and 5xx: the server is busy or broken, the same batch may go through later.
    if (response.status === 429 || response.status >= 500) {
      return { outcome: 'retry', status: response.status, retryAfter: seconds(response.headers.get('retry-after')) };
    }
    // Any other 4xx (bad key, refused body): sending it again won't change the answer.
    return { outcome: 'rejected', status: response.status };
  } catch {
    return { outcome: 'retry' };
  }
};

function seconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : undefined;
}
