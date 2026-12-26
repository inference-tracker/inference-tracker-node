// Who a call is for: the user, the feature, the run, and the call that made it. And which project it goes to.
//
// Set once where work starts, read by every tracked call inside it:
//
//     await context({ userId: uid, feature: 'review-contract', runId: job.id }, async () => {
//       ...  // every tracked call in here is tagged with uid, the feature and job.id
//     });
//
// A run is one use of a feature: one contract reviewed. runId was called taskId before 0.3; the old name still
// works. Anything else worth grouping or filtering by goes in properties, with names the app chooses:
//
//     context({ properties: { contract_type: 'NDA', pages: 12 } }, fn)
//
// An inner block adds its properties to the outer ones; the same name replaces the outer value.
//
// Who pays, when that isn't the user, is the customer (a company with many users). Runs that belong together, the
// steps of a longer job or the turns of a conversation, share a group:
//
//     context({ userId: uid, customerId: org.id, groupId: conversation.id }, fn)
//
// A web app can leave the user and the run to the helper for its framework (web.ts): it starts a run per request,
// and setUser() says who it's for where sign-in is checked. What a block sets wins over what the request has.
//
// Built on AsyncLocalStorage, so each request in a server that runs many at once keeps its own values, through
// awaits, timers and callbacks started inside the block.
//
// A call made by another call names that call as its parent, the way the provider's bill knows it:
//
//     context({ parentProvider: 'fal', parentRequestId: rid }, fn)
//
// project names one of the projects given to init() ({ projects: { support: '<connection string>' } }): the
// block's calls are sent with that project's key instead of the default one.

import { randomUUID } from 'node:crypto';
import * as log from './log.js';
import { state } from './state.js';

const MAX_LEN = 256;
const MAX_PROPERTIES = 50;
const MAX_NAME = 64; // characters of a property's name

/** The app's own names and values, to group and filter by. */
export type Properties = Readonly<Record<string, string | number | boolean>>;

// On a context whose run is only the request's: the end of a call started elsewhere isn't part of it.
export const RUN_OF_REQUEST = Symbol('inference-tracker.run-of-request');
// The request a context is part of: its user may be known only later than the call.
export const REQUEST = Symbol('inference-tracker.request');

export interface Context {
  readonly [RUN_OF_REQUEST]?: boolean;
  readonly [REQUEST]?: RequestScope;
  readonly userId?: string;
  /** Who pays, when that isn't the user: a company with many users. */
  readonly customerId?: string;
  /** The longer job or conversation the run is part of. */
  readonly groupId?: string;
  /** One use of a feature. */
  readonly runId?: string;
  /** @deprecated runId's name before 0.3: the same value. */
  readonly taskId?: string;
  /** What the run does for the user, e.g. "review-contract". */
  readonly feature?: string;
  readonly properties?: Properties;
  readonly parentProvider?: string;
  readonly parentRequestId?: string;
  readonly callName?: string;
  readonly project?: string;
}

export interface ContextOptions {
  userId?: unknown;
  /** Who pays, when that isn't the user: a company with many users. */
  customerId?: unknown;
  /** The longer job or conversation the run is part of. */
  groupId?: unknown;
  /** One use of a feature: the app's own id for the job, request or conversation. */
  runId?: unknown;
  /** @deprecated Use runId. Read only when there's no runId. */
  taskId?: unknown;
  /** What the run does for the user, e.g. "review-contract". */
  feature?: unknown;
  /** Anything else to group or filter by, with names you choose: text, numbers, true or false. */
  properties?: Record<string, unknown> | null;
  parentProvider?: unknown;
  parentRequestId?: unknown;
  callName?: unknown;
  project?: unknown;
  /**
   * Sends what's waiting when the block ends (awaiting the flush, briefly): for runtimes that freeze the process
   * once the response is sent. Only the outermost block with flush: true flushes.
   */
  flush?: boolean;
}

const EMPTY: Context = Object.freeze({});
const FIELDS = ['userId', 'customerId', 'groupId', 'feature', 'parentProvider', 'parentRequestId', 'callName', 'project'] as const;

/** What the block says, without the request's own part. */
function block(): Context {
  return state().context.getStore() ?? EMPTY;
}

export function current(): Context {
  const s = state();
  const ctx = s.context.getStore() ?? EMPTY;
  const request = s.request.getStore();
  return request ? request.fill(ctx) : ctx;
}

/** The context for the end of a call: one started elsewhere (a provider's webhook) isn't part of this request's run. */
export function withoutRequestsRun(ctx: Context): Context {
  return ctx[RUN_OF_REQUEST] ? { ...ctx, runId: undefined, taskId: undefined } : ctx;
}

/**
 * One request the app is serving: who it's for (as soon as that's known), its run, and its feature when the app
 * names one. A user found deep inside is there for every call the request makes.
 */
export class RequestScope {
  readonly runId = randomUUID();
  private userId: string | undefined;
  private customerId: string | undefined;
  private told = false; // setUser() was called: the framework's own user isn't looked up any more

  /** `find` says who's signed in, looked up when a call is made: sign-in is often checked after the request came. */
  constructor(private readonly find?: () => unknown) {}

  tell(userId: unknown, customerId: unknown): void {
    this.told = true;
    this.userId = clean(userId);
    this.customerId = clean(customerId);
  }

  user(): string | undefined {
    if (this.userId === undefined && !this.told && this.find) {
      try {
        const found = this.find();
        if (isPromise(found)) {
          // An async sign-in check: known a moment later, still in time for the record (made when the call ends).
          this.told = true;
          found.then((user) => (this.userId ??= userIdOf(user)), () => undefined);
        } else this.userId = userIdOf(found);
      } catch (error) {
        log.debug("could not read the request's user", error);
      }
    }
    return this.userId;
  }

  customer(userId: string | undefined): string | undefined {
    return userId === undefined || userId === this.userId ? this.customerId : undefined;
  }

  /** The context with what the request knows and no block has set. */
  fill(ctx: Context): Context {
    const filled: { -readonly [K in keyof Context]: Context[K] } = { ...ctx, [REQUEST]: this };
    filled.userId = ctx.userId ?? this.user();
    filled.customerId = ctx.customerId ?? this.customer(ctx.userId);
    // Not on a call made inside another: it's found through its parent.
    if (!ctx.runId && !ctx.parentRequestId) {
      filled.runId = filled.taskId = this.runId;
      filled[RUN_OF_REQUEST] = true;
    }
    return Object.freeze(filled);
  }
}

/**
 * Says who the request being served is for. Call it where sign-in is checked:
 *
 *     const session = await auth();
 *     inferenceTracker.setUser(session.user.id, { customerId: session.organization.id });
 *
 * Every call the request makes is that user's. Needs the helper for the app's framework (express(), hono(), route());
 * anywhere else (a job, a script) it does nothing: use context({ userId }) there.
 */
export function setUser(userId: unknown, options: { customerId?: unknown } = {}): void {
  try {
    const request = state().request.getStore();
    if (request) request.tell(userId, options?.customerId);
    else log.debug('setUser() outside a request does nothing; use context({ userId }, fn)');
  } catch (error) {
    log.warn("could not set the request's user", error);
  }
}

const ID_NAMES = ['id', 'userId', 'user_id', 'sub', 'uid', '_id'];

/** The id in what an app's sign-in gives: the id itself, or an object that has one. Undefined for a visitor. */
export function userIdOf(user: unknown): string | undefined {
  if (typeof user === 'string' || typeof user === 'number' || typeof user === 'bigint') return clean(user);
  if (!user || typeof user !== 'object') return undefined;
  for (const name of ID_NAMES) {
    const value = (user as Record<string, unknown>)[name];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return clean(value);
    if (name === '_id' && value && typeof value === 'object') return clean(value); // a MongoDB id
  }
  return undefined;
}

/**
 * Runs fn with these values added to the current context, and returns what fn returns (a promise stays a
 * promise). Values left out (or null/undefined) are kept from the outer context.
 */
export function context<T>(options: ContextOptions, fn: () => T): T {
  const s = state();
  let next: Context = block();
  try {
    const changes: { -readonly [K in keyof Context]: Context[K] } = {};
    for (const field of FIELDS) {
      const value = clean(options?.[field]);
      if (value !== undefined) changes[field] = value;
    }
    const run = clean(options?.runId) ?? clean(options?.taskId);
    if (run !== undefined) changes.runId = changes.taskId = run;
    const added = cleanProperties(options?.properties);
    if (added) changes.properties = Object.freeze(cleanProperties({ ...next.properties, ...added }) ?? {});
    next = Object.freeze({ ...next, ...changes });
  } catch {
    // keep the outer context
  }
  const flushes = options?.flush === true && s.flushing.getStore() !== true;
  if (!flushes) return s.context.run(next, fn);
  return s.flushing.run(true, () =>
    s.context.run(next, () => {
      let result: T;
      try {
        result = fn();
      } catch (error) {
        void flushNow();
        throw error;
      }
      if (isPromise(result)) {
        return result.then(
          async (value) => {
            await flushNow();
            return value;
          },
          async (error) => {
            await flushNow();
            throw error;
          },
        ) as T;
      }
      void flushNow();
      return result;
    }),
  );
}

// Set by client.ts (which imports this module, so it can't be imported back here).
let flusher: () => Promise<unknown> = async () => true;

export function setFlusher(fn: () => Promise<unknown>): void {
  flusher = fn;
}

async function flushNow(): Promise<void> {
  try {
    await flusher();
  } catch {
    // flush() never throws; nothing else to do
  }
}

function isPromise(value: unknown): value is Promise<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

function clean(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim().slice(0, MAX_LEN);
  return text || undefined;
}

/**
 * Text, numbers and true or false, by name; undefined when there are none. An id or a date becomes text; null, a
 * list or an object is left out, and so is anything past the first 50. Never throws.
 */
export function cleanProperties(properties: unknown): Record<string, string | number | boolean> | undefined {
  const out = new Map<string, string | number | boolean>();
  try {
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) return undefined;
    for (const name of Object.keys(properties)) {
      if (out.size === MAX_PROPERTIES) break;
      try {
        const key = name.trim().slice(0, MAX_NAME);
        const value = property((properties as Record<string, unknown>)[name]);
        if (key && value !== undefined) out.set(key, value);
      } catch {
        // left out
      }
    }
  } catch {
    // keep what was read
  }
  return out.size ? Object.fromEntries(out) : undefined;
}

function property(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'function' || typeof value === 'symbol' || Array.isArray(value) || ArrayBuffer.isView(value)) return undefined;
  const text = clean(value);
  // An object that has no text of its own; one that does (a database's id type) is kept as that.
  return typeof value === 'object' && text?.startsWith('[object ') ? undefined : text;
}
