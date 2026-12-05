// Who a call is for: the user, the task, and the call that made it. And which project it goes to.
//
// Set once where work starts, read by every tracked call inside it:
//
//     await context({ userId: uid, taskId: job.id }, async () => {
//       ...  // every tracked call in here is tagged with uid and job.id
//     });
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

import { state } from './state.js';

const MAX_LEN = 256;

export interface Context {
  readonly userId?: string;
  readonly taskId?: string;
  readonly parentProvider?: string;
  readonly parentRequestId?: string;
  readonly callName?: string;
  readonly project?: string;
}

export interface ContextOptions {
  userId?: unknown;
  taskId?: unknown;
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
const FIELDS = ['userId', 'taskId', 'parentProvider', 'parentRequestId', 'callName', 'project'] as const;

export function current(): Context {
  return state().context.getStore() ?? EMPTY;
}

/**
 * Runs fn with these values added to the current context, and returns what fn returns (a promise stays a
 * promise). Values left out (or null/undefined) are kept from the outer context.
 */
export function context<T>(options: ContextOptions, fn: () => T): T {
  const s = state();
  let next: Context = current();
  try {
    const changes: Record<string, string> = {};
    for (const field of FIELDS) {
      const value = clean(options?.[field]);
      if (value !== undefined) changes[field] = value;
    }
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
