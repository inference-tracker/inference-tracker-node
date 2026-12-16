// What init() attaches, once per process: the fetch wrapper, Node's diagnostics channels, and the watcher of each
// provider. Nothing in the app is replaced but globalThis.fetch (by a Proxy of itself); nothing is attached
// without a key.

import { attachChannels } from './http/channels.js';
import { attachFetch } from './http/fetch.js';
import { addWatcher } from './http/follow.js';
import { anthropicWatcher } from './providers/anthropic.js';
import { falWatcher } from './providers/fal.js';
import { googleWatcher } from './providers/google.js';
import { higgsfieldWatcher } from './providers/higgsfield.js';
import { modalWatcher } from './providers/modal.js';
import { openaiWatcher } from './providers/openai.js';
import { eachlabsWatcher, prunaWatcher } from './providers/predictions.js';
import { runpodWatcher } from './providers/runpod.js';
import { typesafeWatcher } from './providers/typesafe.js';
import { state } from './state.js';

export function watchers(): void {
  // Order matters where hosts overlap: Azure AI Foundry serves Anthropic's API under /anthropic/ on the same hosts
  // as OpenAI's.
  addWatcher(anthropicWatcher);
  addWatcher(openaiWatcher);
  addWatcher(googleWatcher);
  addWatcher(falWatcher);
  addWatcher(higgsfieldWatcher);
  addWatcher(typesafeWatcher);
  addWatcher(runpodWatcher);
  addWatcher(modalWatcher);
  addWatcher(eachlabsWatcher);
  addWatcher(prunaWatcher);
}

export function attach(): void {
  watchers();
  const s = state();
  if (s.attached) return;
  s.attached = true;
  attachChannels();
  attachFetch();
}
