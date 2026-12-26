// What a run made for the user, and whether it reached them.
//
//     inferenceTracker.output('photo_2', { type: 'image', url: photo.url });
//     inferenceTracker.output('answer', { text: answer });
//     inferenceTracker.output('photo_3', { type: 'image', url: photo.url, delivered: false });   // made, but never shown
//
// The first argument is the app's own id for the result, one that never changes: the same as output_id when a user
// rates it. The run is the current one (context({ runId }), or the request's), or runId. Sent in the background with
// the key the records use; never throws, and does nothing without init().

import { active, clientOf } from './client.js';
import { keep } from './content.js';
import { current } from './context.js';
import * as log from './log.js';

export const TYPES = ['text', 'image', 'video', 'audio', 'file'] as const;
export type OutputType = (typeof TYPES)[number];
const MAX_URL = 2000;

export interface OutputOptions {
  /** "text" when left out and there's a text, else "file". */
  type?: OutputType;
  /** Where it is. A file's own bytes are never sent. */
  url?: string;
  /** Its words. */
  text?: string;
  /** false when it never reached the user. */
  delivered?: boolean;
  runId?: unknown;
  /** When it was made; now when left out. */
  createdAt?: Date | number;
}

/** Records one result of a run. */
export function output(id?: unknown, options: OutputOptions = {}): void {
  try {
    if (!active()) return;
    const ctx = current();
    const run = short(options?.runId) ?? ctx.runId;
    if (!run) {
      log.warnOnce('output-run', 'output() needs a run: call it inside context({ runId }) or pass runId');
      return;
    }
    const { type, url, text, delivered = true, createdAt } = options ?? {};
    const known = (TYPES as readonly unknown[]).includes(type);
    if (type !== undefined && !known) log.warnOnce(`output-type:${type}`, `output type ${JSON.stringify(type)} isn't one of ${TYPES.join(', ')}; sent as a file`);
    const made = createdAt instanceof Date ? createdAt.getTime() / 1000 : createdAt;
    const body: Record<string, unknown> = {
      run_id: run,
      output: short(id),
      type: known ? type : type === undefined && text !== undefined ? 'text' : 'file',
      url: typeof url === 'string' && /^https?:\/\//i.test(url.trim()) && url.length <= MAX_URL ? url.trim() : undefined,
      text: text === undefined || text === null ? undefined : keep(String(text)),
      delivered: delivered !== false,
      created_at: typeof made === 'number' && Number.isFinite(made) ? made : Date.now() / 1000,
    };
    clientOf(ctx.project)?.output(JSON.parse(JSON.stringify(body)));
  } catch (error) {
    log.warn('could not record an output', error);
  }
}

function short(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value).trim().slice(0, 256) || undefined;
}
