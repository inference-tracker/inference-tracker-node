// A run per request, and who it's for, in the common web frameworks.
//
//     app.use(inferenceTracker.express());                          // Express
//     app.use(inferenceTracker.hono());                             // Hono
//     export const POST = inferenceTracker.route(handler);          // a Next.js route handler, or any function
//
// Every tracked call a request makes gets the request's own run id and its user: who the framework says is signed in
// (Express: req.user, req.auth, req.session's user; Hono: c.get('user'), c.get('jwtPayload')), or whoever setUser()
// says, called where sign-in is checked. { user } reads it another way: a function given the request; it may be async.
//
// A route names its feature; without one, its calls have none (a name is never made up from the address):
//
//     app.post('/contracts/:id/review', inferenceTracker.express({ feature: 'review-contract' }), handler);
//     export const POST = inferenceTracker.route(handler, { feature: 'review-contract' });
//
// What context() sets inside the request wins. Without init(), or if anything here fails, requests go through as if it
// weren't there.

import { active } from './client.js';
import { context, RequestScope, userIdOf } from './context.js';
import * as log from './log.js';
import { state } from './state.js';

export interface RequestOptions<R = any> {
  /** Who the request is for: an id, or an object with one. May be async. */
  user?: (request: R) => unknown;
  /** What the route does for the user, e.g. "review-contract". */
  feature?: string;
}

/** Runs fn in a request of its own; inside one already, only the feature is added. */
function serve<T>(scope: () => RequestScope, options: RequestOptions, fn: () => T, flush = false): T {
  if (!active()) return fn();
  const s = state();
  const inner = () => (options.feature || flush ? context({ feature: options.feature, flush }, fn) : fn());
  if (s.request.getStore()) return inner();
  return s.request.run(scope(), inner);
}

/** The first of these that is someone. */
function firstUser(...found: (() => unknown)[]): string | undefined {
  for (const find of found) {
    const id = userIdOf(find());
    if (id !== undefined) return id;
  }
  return undefined;
}

/** Middleware for Express 4 and 5 (and anything that takes Express middleware). */
export function express(options: RequestOptions = {}): (req: any, res: any, next: (error?: unknown) => void) => void {
  return (req, _res, next) => {
    const find = () =>
      options.user
        ? options.user(req)
        : firstUser(
            () => req.user,
            () => (typeof req.auth === 'function' ? req.auth() : req.auth), // Clerk's is a function
            () => req.session?.user,
            () => req.session?.userId,
          );
    serve(() => new RequestScope(find), options, next);
  };
}

/** Middleware for Hono. */
export function hono(options: RequestOptions = {}): (c: any, next: () => Promise<void>) => Promise<void> {
  return (c, next) => {
    const find = () =>
      options.user
        ? options.user(c)
        : firstUser(
            () => c.get('user'),
            () => c.get('jwtPayload'),
            () => c.get('session')?.user,
            () => c.get('session')?.userId,
          );
    return serve(() => new RequestScope(find), options, next);
  };
}

/**
 * A Next.js route handler (or any function that answers one request: a server action, a Lambda handler) that runs in a
 * request of its own. With init(..., { background: false }), what it recorded is sent before it answers.
 */
export function route<F extends (...args: any[]) => any>(handler: F, options: RequestOptions<Parameters<F>[0]> = {}): F {
  if (typeof handler !== 'function') {
    log.warn('route() needs the handler function');
    return handler;
  }
  const tracked = function (this: unknown, ...args: any[]) {
    const s = state();
    const flush = active() && ![...s.clients.values()].some((client) => client.background) && !canWait();
    const scope = () => {
      const made = new RequestScope(() => options.user?.(args[0]));
      // Started now, beside the handler: nothing sets the user later here, and an async one is then known in time.
      if (options.user) s.request.run(made, () => made.user());
      return made;
    };
    return serve(scope, options, () => handler.apply(this, args), flush);
  };
  return tracked as unknown as F;
}

// --- hosts that freeze the process once the answer is sent ----------------------------------------------------

type Waiter = (promise: Promise<unknown>) => void;

/**
 * The host's own "keep going until this is done" for the request being served, when it has one: Vercel's functions put
 * it here (what @vercel/functions' waitUntil() uses), and Next.js for hosts that give it one (what after() uses).
 */
export function waiter(): Waiter | undefined {
  for (const name of ['@vercel/request-context', '@next/request-context']) {
    try {
      const waitUntil = (globalThis as any)[Symbol.for(name)]?.get?.()?.waitUntil;
      if (typeof waitUntil === 'function') return waitUntil;
    } catch {
      // not in a request
    }
  }
  return undefined;
}

function canWait(): boolean {
  return waiter() !== undefined;
}
