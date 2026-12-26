// One state per process, kept on globalThis: the ESM and CommonJS builds of this package (and copies a bundler
// makes, one per server bundle) can all be loaded in one process, and they must share one context, one queue and
// one set of hooks, or a record made through one copy would miss the user set through another.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context, RequestScope } from './context.js';
import type { Client } from './sender.js';

export interface State {
  context: AsyncLocalStorage<Context>;
  // Set while this library itself makes a request, or while one layer already follows a request: the other
  // layers stand aside, so each call is recorded once.
  bypass: AsyncLocalStorage<Bypass>;
  // Inside a context(..., { flush: true }) block: inner ones leave the flush to the outermost.
  flushing: AsyncLocalStorage<boolean>;
  // The request a web framework is serving (see web.ts): shared by everything that works on it.
  request: AsyncLocalStorage<RequestScope>;
  clients: Map<string, Client>; // by project name; "" is the default project
  settings: string | null; // what the last init() was given, to make a second call with the same values free
  attached: boolean;
  originalFetch: typeof fetch | undefined; // the fetch init() found, for sending batches
  exitHook: boolean;
  content: boolean; // whether records carry what was sent and what came back
}

export interface Bypass {
  // The app's functions, read where the request was made (the fetch wrapper), for a lower layer that can't.
  code?: string[] | null;
  // The request is followed by a layer above (the fetch wrapper): lower layers record nothing.
  followed?: boolean;
  // This library is sending records: no layer looks at it.
  own?: boolean;
}

const KEY = Symbol.for('inference-tracker.state');

export function state(): State {
  const g = globalThis as unknown as Record<symbol, State | undefined>;
  let s = g[KEY];
  if (!s) {
    s = {
      context: new AsyncLocalStorage<Context>(),
      bypass: new AsyncLocalStorage<Bypass>(),
      flushing: new AsyncLocalStorage<boolean>(),
      request: new AsyncLocalStorage<RequestScope>(),
      clients: new Map(),
      settings: null,
      attached: false,
      originalFetch: typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined,
      exitHook: false,
      content: false,
    };
    g[KEY] = s;
  }
  s.request ??= new AsyncLocalStorage<RequestScope>(); // a copy of an older version made the state
  return s;
}
