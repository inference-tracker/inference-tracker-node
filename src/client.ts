// The process-wide setup: init(), record(), flush(), shutdown().
//
//     import * as inferenceTracker from 'inference-tracker-node';
//     inferenceTracker.init('https://<key>@<host>', { environment: 'prod', repo: 'acme/photos-api' });
//
// The first argument is the string the product gives when a key is made: where records go, with the key in it.
// INFERENCE_TRACKER_DSN, when set, wins over it, so it can be replaced without changing the code. Without a
// string nothing is sent, and every hook does nothing: no answer is read, no body parsed.
//
// content: true also sends what each call was sent and what came back (see content.ts); off by default.
//
// Projects: one process can send some calls to another project, each with its own key:
//
//     init(DSN, { projects: { support: SUPPORT_DSN } });
//     await context({ project: 'support', userId }, () => draftReply(...));
//
// INFERENCE_TRACKER_DSN_SUPPORT (the name in capitals, other characters as _) wins over the string passed for
// that project. A call in a project that has no string is not sent anywhere (it is never sent with another
// project's key): its records are dropped, said once in the log.

import { attach, watchers } from './attach.js';
import { current, setFlusher } from './context.js';
import * as log from './log.js';
import { newRecord, type Rec, type RecordInput } from './record.js';
import { Client, type SenderOptions } from './sender.js';
import { state } from './state.js';

export const DSN_ENV = 'INFERENCE_TRACKER_DSN';
export const REPO_ENV = 'INFERENCE_TRACKER_REPO';
export const ENVIRONMENT_ENV = 'INFERENCE_TRACKER_ENVIRONMENT';
export const CONTENT_ENV = 'INFERENCE_TRACKER_CONTENT';
export const DEFAULT_PATH = '/api/ingest';

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
// Without a repo, the name the deploy host gives the running service says roughly where records come from.
const SERVICE_ENV = [
  'K_SERVICE',
  'AWS_LAMBDA_FUNCTION_NAME',
  'FLY_APP_NAME',
  'RENDER_SERVICE_NAME',
  'RAILWAY_SERVICE_NAME',
  'WEBSITE_SITE_NAME',
];

export interface InitOptions extends SenderOptions {
  /** The GitHub repository this code lives in, "owner/name". INFERENCE_TRACKER_REPO when left out. */
  repo?: string;
  /** "prod", "staging"... INFERENCE_TRACKER_ENVIRONMENT when left out. */
  environment?: string;
  /** Other projects this process sends to, by name: the string for each. See context({ project }). */
  projects?: Record<string, string | undefined | null>;
  /** false: no hooks; wrap fetch yourself with wrapFetch(). Default true. */
  attach?: boolean;
  /**
   * true: each record also carries what was sent and what came back, without files, headers or keys, up to 64 KB
   * each. INFERENCE_TRACKER_CONTENT=1 turns it on without a change to the code, 0 turns it off. Default false.
   */
  content?: boolean;
  logger?: log.Logger;
}

/** (url, key) from "https://<key>@<host>[/path]", null when it isn't one. The path is /api/ingest unless given. */
export function parseDsn(dsn: unknown): { url: string; key: string } | null {
  if (typeof dsn !== 'string') return null;
  try {
    const u = new URL(dsn.trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.username || u.password || !u.hostname) return null;
    const path = u.pathname && u.pathname !== '/' ? u.pathname : DEFAULT_PATH;
    return { url: `${u.protocol}//${u.host}${path}`, key: decodeURIComponent(u.username) };
  } catch {
    return null;
  }
}

/** "owner/name" from what init() was given (a GitHub address or a name ending in .git works too), else null. */
export function cleanRepo(repo: unknown): string | null {
  if (typeof repo !== 'string') return null;
  let name = repo.trim().replace(/^(?:https?:\/\/|git@)?github\.com[/:]/, '');
  name = name.replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
  return REPO.test(name) ? name : null;
}

export function hostService(): string | null {
  for (const name of SERVICE_ENV) {
    const value = (process.env[name] ?? '').trim();
    if (value) return value.slice(0, 200);
  }
  return null;
}

export function projectEnv(name: string): string {
  return `${DSN_ENV}_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function dsnFor(passed: unknown, envName: string): { url: string; key: string } | null {
  const fromEnv = process.env[envName];
  if (fromEnv) {
    const parsed = parseDsn(fromEnv);
    if (parsed) return parsed;
    log.warn(`${envName} isn't a https://<key>@<host> string; ignored`);
  }
  return parseDsn(passed);
}

/**
 * Starts sending. Safe to call again: with the same values it does nothing, so it can sit at the top of every
 * entry point (a server, a worker, a script). Other values replace the senders (the old ones send what they
 * have). Returns whether records will be sent.
 */
export function init(dsn?: string | null, options: InitOptions = {}): boolean {
  const s = state();
  try {
    if (options.logger) log.setLogger(options.logger);
    const { repo: givenRepo, environment: givenEnv, projects, attach: shouldAttach, content: askedContent, logger: _logger, post, ...senderOptions } = options;
    const main = dsnFor(dsn, DSN_ENV);
    const environment = givenEnv || process.env[ENVIRONMENT_ENV] || null;
    const given = givenRepo || process.env[REPO_ENV];
    const repo = cleanRepo(given);
    if (given && repo === null) log.warn(`repo ${JSON.stringify(given)} isn't an owner/name; ignored`);

    const wanted = new Map<string, { url: string; key: string }>();
    if (main) wanted.set('', main);
    for (const [name, value] of Object.entries(projects ?? {})) {
      const clean = String(name).trim();
      if (!clean) continue;
      const parsed = dsnFor(value, projectEnv(clean));
      if (parsed) wanted.set(clean, parsed);
      else log.warn(`project "${clean}" has no https://<key>@<host> string (or ${projectEnv(clean)}); its calls won't be sent`);
    }

    s.content = wantsContent(askedContent);
    const settings = JSON.stringify({ wanted: [...wanted], environment, repo, senderOptions, hasPost: !!post });
    if (settings === s.settings) return s.clients.size > 0;

    const old = [...s.clients.values()];
    s.clients = new Map();
    const service = hostService();
    for (const [name, where] of wanted) {
      s.clients.set(name, new Client({ ...where, environment, repo, service, project: name }, { ...senderOptions, post }));
    }
    s.settings = settings;
    for (const client of old) void client.shutdown();
    if (!main && wanted.size === 0) log.warn('no https://<key>@<host> string set; records won\'t be sent');
    if (!main && wanted.size > 0) log.warn('no string for the default project: only calls in a named project are sent');
    if (s.clients.size > 0) {
      if (shouldAttach !== false) attach();
      else watchers(); // wrapFetch() still needs to know the providers
    }
    if (s.clients.size > 0) exitHook();
    return s.clients.size > 0;
  } catch (error) {
    log.warn('could not start; records won\'t be sent', error);
    return false;
  }
}

function wantsContent(asked: unknown): boolean {
  const set = (process.env[CONTENT_ENV] ?? '').trim().toLowerCase();
  return set ? !['0', 'false', 'no', 'off'].includes(set) : asked === true;
}

/** Whether records are being kept: the hooks do nothing (read no answer, parse no body) when not. */
export function active(): boolean {
  return state().clients.size > 0;
}

/** Whether the calls of the current context have somewhere to go: their project has a string. */
export function activeHere(project: string | undefined = current().project): boolean {
  return state().clients.has(project ?? '');
}

/** The client that sends for a project; one without a string has none (said once in the log). */
export function clientOf(project: string | undefined): Client | undefined {
  const client = state().clients.get(project ?? '');
  if (!client && state().clients.size > 0) log.warnOnce(`project:${project}`, `no string for project "${project}"; its calls aren't sent`);
  return client;
}

/** Queues a finished record for its project. */
export function send(r: Rec): void {
  try {
    clientOf(r.project)?.record(r);
  } catch (error) {
    log.warn('could not queue a record', error);
  }
}

/**
 * Records a call no hook covers: a provider reached some other way. Who it was for, and the app's functions, come
 * from where record() is called. Never throws.
 *
 *     record({ provider: 'higgsfield', model, requestId, phase: 'start', settings: { resolution } })
 */
export function record(input: RecordInput): void {
  try {
    if (!active() || !input || typeof input.provider !== 'string') return;
    send(newRecord(input));
  } catch (error) {
    log.warn('could not record a call', error);
  }
}

/** Sends what's waiting, briefly (flushTimeout, 1 second by default). True when nothing is left. Never throws. */
export async function flush(timeoutS?: number): Promise<boolean> {
  try {
    const clients = [...state().clients.values()];
    const done = await Promise.all(clients.map((c) => c.flush(timeoutS)));
    return done.every(Boolean);
  } catch {
    return false;
  }
}

/** Sends what's left, retrying for up to `timeoutS` seconds, and stops the background timers. */
export async function shutdown(timeoutS = 5): Promise<void> {
  try {
    await Promise.all([...state().clients.values()].map((c) => c.shutdown(timeoutS)));
  } catch {
    // never reaches the app
  }
}

setFlusher(flush);

/**
 * Sends what's left when the event loop runs out (the senders keep running: the app may do more). A signal handler is never added: it would change how the app stops. */
function exitHook(): void {
  const s = state();
  if (s.exitHook) return;
  s.exitHook = true;
  let running = false;
  process.on('beforeExit', () => {
    if (running || [...s.clients.values()].every((c) => c.pending() === 0)) return;
    running = true;
    void Promise.all([...s.clients.values()].map((c) => c.drainNow(5))).finally(() => {
      running = false;
    });
  });
}
