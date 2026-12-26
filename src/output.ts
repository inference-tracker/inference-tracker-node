// What a run made for the user, and whether it reached them.
//
//     inferenceTracker.output('photo_2', { type: 'image', url: photo.url });
//     inferenceTracker.output('answer', { text: answer });
//     inferenceTracker.output('photo_3', { type: 'image', url: photo.url, delivered: false });   // made, but never shown
//
// The first argument is the app's own id for the result, one that never changes: the same as output_id when a user
// rates it. The run is the current one (context({ runId }), or the request's), or runId. Sent again for the same run and
// id, it updates what's there: what's left out stays. Sent in the background with the key the records use; never
// throws, and does nothing without init().

import { active, clientOf } from './client.js';
import { keep } from './content.js';
import { current } from './context.js';
import * as log from './log.js';

export const TYPES = ['text', 'image', 'video', 'audio', 'file'] as const;
export type OutputType = (typeof TYPES)[number];
const MAX_URL = 4000;

export interface OutputOptions {
  /** "text" when left out and there's a text, "file" when there's a url. */
  type?: OutputType;
  /** Where it is. A file's own bytes are never sent. */
  url?: string;
  /** Its words. */
  text?: string;
  /** true when it reached the user, false when it never did. Left out, nothing is said about it. */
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
    const { url, delivered, createdAt } = options ?? {};
    let { type, text } = options ?? {};
    const where = address(url);
    if (type != null && !(TYPES as readonly unknown[]).includes(type)) {
      log.warnOnce(`output-type:${type}`, `output type ${JSON.stringify(type)} isn't one of ${TYPES.join(', ')}; sent as a file`);
      type = 'file';
    }
    // An output is a text or a file, never both; the server refuses one that says it's both.
    if (where || (type != null && type !== 'text')) {
      if (text) log.warnOnce('output-both', "an output is a file or a text, not both; its text isn't sent");
      text = undefined;
      type = type == null || type === 'text' ? 'file' : type;
    } else if (text != null) type = 'text';
    if (type == null && where === undefined && text == null && delivered == null) {
      log.warnOnce('output-empty', 'output() needs a url, a text or delivered');
      return;
    }
    const made = createdAt instanceof Date ? createdAt.getTime() / 1000 : createdAt;
    const body: Record<string, unknown> = {
      run_id: run,
      output: short(id),
      type: type ?? undefined,
      url: where,
      text: text == null ? undefined : text === '' ? '' : keep(String(text)),
      delivered: delivered == null ? undefined : Boolean(delivered),
      created_at: typeof made === 'number' && Number.isFinite(made) && made > 0 ? made : Date.now() / 1000,
    };
    clientOf(ctx.project)?.output(JSON.parse(JSON.stringify(body)));
  } catch (error) {
    log.warn('could not record an output', error);
  }
}

function address(url: unknown): string | undefined {
  if (url === undefined || url === null) return undefined;
  const text = String(url).trim(); // a URL object too
  if (text === '') return ''; // takes the address back
  if (/^https:\/\//i.test(text) && text.length <= MAX_URL) return text;
  log.warnOnce('output-url', `an output's url is an https:// address of at most ${MAX_URL} characters`); // never a file's own bytes
  return undefined;
}

function short(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value).trim().slice(0, 256) || undefined;
}
