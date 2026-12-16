// The fetch layer: every modern AI SDK on Node sends its requests with fetch (openai 5 and later, @anthropic-ai/sdk
// and its Bedrock and Foundry clients, @google/genai, @fal-ai/client, the Vercel AI SDK's providers, plain fetch).
// init() puts a wrapper on globalThis.fetch; wrapFetch() makes one for an SDK given its own fetch.
//
// The wrapper is a Proxy of the fetch it wraps: same function, same properties. A request to a host no watcher
// knows goes straight through, untouched. For a provider's request, the answer the app gets is the original
// Response object; when the provider's watcher wants the body, a clone of it is read beside the app (the clone
// shares the stream: nothing is fetched twice, and an abort ends both).

import { active } from '../client.js';
import * as log from '../log.js';
import { state } from '../state.js';
import { follow, type Follow } from './follow.js';

const WRAPPED = Symbol.for('inference-tracker.fetch');

/** A fetch that records the provider calls made with it. Pass it to an SDK that takes its own fetch. */
export function wrapFetch<F extends typeof fetch>(fetchFn: F): F {
  if (typeof fetchFn !== 'function') return fetchFn;
  if ((fetchFn as any)[WRAPPED]) return fetchFn;
  const proxy = new Proxy(fetchFn, {
    apply(target, thisArg, args: any[]) {
      const s = state();
      const store = s.bypass.getStore();
      if (!active() || store?.own || store?.followed) return Reflect.apply(target, thisArg, args);
      const followed = start(args);
      if (!followed) return Reflect.apply(target, thisArg, args);
      let pending: Promise<Response>;
      try {
        pending = s.bypass.run({ followed: true, code: followed.ex.code }, () => Reflect.apply(target, thisArg, args));
      } catch (error) {
        followed.fail(error);
        throw error;
      }
      return Promise.resolve(pending).then(
        (response) => {
          observe(followed, response);
          return response;
        },
        (error) => {
          followed.fail(error);
          throw error;
        },
      );
    },
    get(target, key, receiver) {
      if (key === WRAPPED) return true;
      return Reflect.get(target, key, receiver);
    },
  });
  return proxy as F;
}

function start(args: any[]): Follow | null {
  try {
    const [input, init] = args;
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const url = new URL(isRequest ? input.url : input instanceof URL ? input.href : String(input));
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined));
    return follow({
      method: init?.method ?? (isRequest ? input.method : 'GET'),
      url,
      requestHeader: (name) => headers.get(name) ?? undefined,
      body: init?.body, // a Request's own body is a stream: not read
    });
  } catch {
    return null;
  }
}

function observe(followed: Follow, response: Response): void {
  try {
    if (response.redirected && response.url) followed.ex.responseUrl = new URL(response.url);
    const wanted = followed.answer(response.status, (name) => response.headers.get(name) ?? undefined);
    if (!wanted) return;
    if (!response.body || response.bodyUsed) return followed.noBody();
    const clone = response.clone();
    void read(followed, clone);
  } catch (error) {
    log.debug('could not read an answer beside the app', error);
    followed.noBody();
  }
}

async function read(followed: Follow, clone: Response): Promise<void> {
  try {
    const reader = clone.body!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) followed.chunk(value);
    }
  } catch {
    // cut off (an abort, a broken connection): what was read counts
  }
  followed.end();
}

/** Puts the wrapper on globalThis.fetch. Done once; a later replacement of fetch (by a framework) wraps ours. */
export function attachFetch(): void {
  try {
    if (typeof globalThis.fetch !== 'function') return;
    if ((globalThis.fetch as any)[WRAPPED]) return;
    globalThis.fetch = wrapFetch(globalThis.fetch);
  } catch (error) {
    log.warn("couldn't wrap fetch; its calls are seen by the lower layer only", error);
  }
}
