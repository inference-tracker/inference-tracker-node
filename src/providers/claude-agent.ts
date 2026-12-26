// The Claude Agent SDK (@anthropic-ai/claude-agent-sdk) runs Claude Code in a child process: its model calls leave
// from that process, where no hook of this one sees them. They're recorded from the messages query() gives back:
//
//     import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
//     const query = inferenceTracker.claudeAgent.track(sdkQuery);
//
// - With includePartialMessages, each model round trip streams its message_start (the message id, the model, the
//   input side of the usage) and message_delta (the final output count): one "call" record per round trip, with the
//   message id as request id.
// - The result message's modelUsage holds every model call of the query() call (subagents, compaction...), but as
//   running totals that a resumed session starts from its saved ones. So it's used only for what the round trips
//   didn't cover, and only when where it started from is known (a new session, or one this process saw the last
//   result of): one record per model, without a request id.
//
// Who the calls are for, and the app's functions, are read where query() is called. The provider comes from the
// child's environment (options.env, else this process's): CLAUDE_CODE_USE_BEDROCK, _VERTEX or _FOUNDRY, else
// Anthropic's API; the result names it per model when it can.

import { activeHere } from '../client.js';
import * as code from '../code.js';
import { Gatherer, keepsContent } from '../content.js';
import { current, type Context } from '../context.js';
import { get, isObject, num } from '../http/exchange.js';
import * as log from '../log.js';
import { newRecord } from '../record.js';
import { anthropicUnits, ANTHROPIC, BEDROCK } from './anthropic.js';
import { emit, keyHint } from './common.js';
import { AZURE, VERTEX } from './openai.js';

type Usage = { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; webSearchRequests: number };
const ZERO: Usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0 };
const PROVIDERS: Record<string, string> = { bedrock: BEDROCK, firstParty: ANTHROPIC, vertex: VERTEX, foundry: AZURE };

// The last modelUsage seen per session, so the next query() that resumes it knows where its totals start.
const lastTotals = new Map<string, Record<string, Usage>>();
const MAX_SESSIONS = 5000;

// One name for a model's spellings. On Bedrock and Vertex the totals name what was asked for
// ("eu.anthropic.claude-opus-4-5-20251101-v1:0"), the round trips what answered ("claude-opus-4-5-20251101").
const plain = (model: string) => model.toLowerCase().replace(/^.*anthropic\./, '').replace(/\[.*\]$/, '').replace(/-v\d+(:\d+)?$/, '').replace(/[-@]\d{8}$/, '');

interface Where {
  provider: string;
  place: Record<string, string>;
}

function whereFrom(env: Record<string, string | undefined>): Where {
  const on = (name: string) => ['1', 'true', 'yes'].includes(String(env[name] ?? '').toLowerCase());
  if (on('CLAUDE_CODE_USE_BEDROCK')) {
    const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
    return { provider: BEDROCK, place: region ? { aws_region: region } : {} };
  }
  if (on('CLAUDE_CODE_USE_VERTEX')) {
    const project = env.ANTHROPIC_VERTEX_PROJECT_ID ?? env.GOOGLE_CLOUD_PROJECT;
    return { provider: VERTEX, place: project ? { gcp_project: project } : {} };
  }
  if (on('CLAUDE_CODE_USE_FOUNDRY')) {
    const resource = env.ANTHROPIC_FOUNDRY_RESOURCE ?? (env.ANTHROPIC_FOUNDRY_BASE_URL ? safeHost(env.ANTHROPIC_FOUNDRY_BASE_URL) : undefined);
    return { provider: AZURE, place: resource ? { azure_resource: resource } : {} };
  }
  const place: Record<string, string> = {};
  const hint = keyHint(env.ANTHROPIC_API_KEY ?? env.CLAUDE_CODE_OAUTH_TOKEN ?? env.ANTHROPIC_AUTH_TOKEN);
  if (hint) place.key_hint = hint;
  if (!env.ANTHROPIC_API_KEY && (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN)) place.anthropic_auth = 'oauth';
  return { provider: ANTHROPIC, place };
}

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).hostname.split('.')[0] || undefined;
  } catch {
    return undefined;
  }
}

class Turn {
  private readonly open = new Map<string, { id?: string; model?: string; usage: Record<string, unknown>; started: number; content: Gatherer | null }>();
  private readonly covered = new Map<string, Usage>(); // per model, what the round trips recorded
  private streamed = false;

  constructor(
    private readonly where: Where,
    private readonly ctx: Context,
    private readonly functions: string[] | null,
    private readonly fresh: boolean, // a new session: its totals start at zero
    private readonly requestedModel: string | undefined,
    private prompt?: unknown, // what was asked, for the first call's content
  ) {}

  see(message: any): void {
    if (!isObject(message)) return;
    if (message.type === 'stream_event') this.event(message);
    else if (message.type === 'result') this.result(message);
  }

  private event(message: any): void {
    const event = message.event;
    const key = String(message.parent_tool_use_id ?? '');
    const type = get(event, 'type');
    if (type === 'message_start') {
      this.streamed = true;
      this.close(key);
      const m = get(event, 'message');
      this.open.set(key, { id: get(m, 'id'), model: get(m, 'model'), usage: { ...(get(m, 'usage') ?? {}) }, started: Date.now() / 1000, content: keepsContent() ? new Gatherer() : null });
    } else if (type === 'message_delta') {
      const turn = this.open.get(key);
      if (turn && isObject(event.usage)) Object.assign(turn.usage, event.usage);
      turn?.content?.see(event);
    } else if (type === 'message_stop') {
      this.close(key);
    } else this.open.get(key)?.content?.see(event);
  }

  private close(key: string): void {
    const turn = this.open.get(key);
    if (!turn) return;
    this.open.delete(key);
    const units = anthropicUnits({ usage: turn.usage });
    const model = turn.model ?? this.requestedModel ?? null;
    const input = key === '' ? this.prompt : undefined;
    if (key === '') this.prompt = undefined;
    if (model) {
      const c = this.covered.get(plain(model)) ?? { ...ZERO };
      c.inputTokens += num(turn.usage.input_tokens) ?? 0;
      c.outputTokens += num(turn.usage.output_tokens) ?? 0;
      c.cacheReadInputTokens += num(turn.usage.cache_read_input_tokens) ?? 0;
      c.cacheCreationInputTokens += num(turn.usage.cache_creation_input_tokens) ?? 0;
      c.webSearchRequests += num(get(turn.usage, 'server_tool_use', 'web_search_requests')) ?? 0;
      this.covered.set(plain(model), c);
    }
    emit(
      newRecord(
        {
          provider: this.where.provider,
          model,
          requestId: turn.id ?? null,
          status: 'ok',
          startedAt: turn.started,
          durationS: Math.round((Date.now() / 1000 - turn.started) * 1000) / 1000,
          units,
          settings: { ...this.where.place },
          input,
          output: turn.content?.answer(),
        },
        this.ctx,
        this.functions,
      ),
    );
  }

  private result(message: any): void {
    for (const key of [...this.open.keys()]) this.close(key);
    const totals = message.modelUsage;
    const session = typeof message.session_id === 'string' ? message.session_id : undefined;
    if (!isObject(totals)) return;
    const before = session ? lastTotals.get(session) : undefined;
    if (session) {
      lastTotals.set(session, structuredClone(totals) as Record<string, Usage>);
      while (lastTotals.size > MAX_SESSIONS) lastTotals.delete(lastTotals.keys().next().value as string);
    }
    if (!before && !this.fresh) {
      if (!this.streamed) log.warnOnce('claude-agent-resume', 'a resumed Claude Agent SDK session without includePartialMessages: its calls can\'t be told apart from earlier turns, so they aren\'t recorded');
      return;
    }
    for (const [model, total] of Object.entries(totals as Record<string, any>)) {
      const start = before?.[model] ?? ZERO;
      const seen = this.covered.get(plain(model)) ?? ZERO;
      const left = (field: keyof Usage) => Math.max(0, (num(total[field]) ?? 0) - (num(start[field]) ?? 0) - seen[field]);
      const input = left('inputTokens');
      const output = left('outputTokens');
      const read = left('cacheReadInputTokens');
      const written = left('cacheCreationInputTokens');
      const searches = left('webSearchRequests');
      if (!input && !output && !read && !written && !searches) continue;
      const units = anthropicUnits({ usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: written, server_tool_use: { web_search_requests: searches } } });
      const provider = (typeof total.provider === 'string' && PROVIDERS[total.provider]) || this.where.provider;
      emit(newRecord({ provider, model, status: 'ok', units, settings: { ...this.where.place, totals: true } }, this.ctx, this.functions));
    }
  }

  end(): void {
    for (const key of [...this.open.keys()]) this.close(key);
  }
}

function wrapQuery(q: any, turn: Turn): any {
  if (!q || typeof q !== 'object') return q;
  const observe = (r: any) => {
    try {
      if (r && r.done) turn.end();
      else turn.see(r?.value);
    } catch (error) {
      log.warn('could not record a Claude Agent SDK message', error);
    }
    return r;
  };
  const proxy: any = new Proxy(q, {
    get(target, key) {
      if (key === 'next') return (...args: unknown[]) => Promise.resolve(target.next(...args)).then(observe);
      if (key === 'return' || key === 'throw') {
        return (...args: unknown[]) => {
          try {
            turn.end();
          } catch {
            // never in the app's way
          }
          return target[key](...args);
        };
      }
      if (key === Symbol.asyncIterator) return () => proxy;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return proxy;
}

/**
 * The SDK's query function, recording the model calls of every query it starts. Use the result exactly like the
 * original. Without a key, it's the original, untouched.
 */
export function track<F extends (...args: any[]) => any>(queryFn: F): F {
  if (typeof queryFn !== 'function') return queryFn;
  const tracked = function (this: unknown, ...args: any[]) {
    const q = queryFn.apply(this, args);
    try {
      if (!activeHere()) return q;
      const options = get(args[0], 'options') ?? {};
      const env = isObject(options.env) ? options.env : process.env;
      const fresh = !options.resume && !options.continue;
      return wrapQuery(q, new Turn(whereFrom(env), current(), code.functions(), fresh, typeof options.model === 'string' ? options.model : undefined, typeof args[0]?.prompt === 'string' ? args[0].prompt : undefined));
    } catch (error) {
      log.warn('could not track a Claude Agent SDK query', error);
      return q;
    }
  };
  return tracked as unknown as F;
}

