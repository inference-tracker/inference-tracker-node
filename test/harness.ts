// A fake network for tests: every connection to a host that isn't local goes to a fake provider server on
// 127.0.0.1 instead (tls.connect and net.connect are redirected, so real SDKs run their real HTTP stacks:
// node:http, undici's fetch, node-fetch). Nothing can leave the machine. Records go to an ingest catcher, also on
// 127.0.0.1, through the library's own sender.

import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';

export interface FakeRequest {
  method: string;
  host: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json(): any;
}

export interface FakeResponse {
  status?: number;
  headers?: Record<string, string | undefined>;
  json?: unknown;
  /** Server-sent events: each is sent as `data: <JSON>\n\n`, in its own write. */
  sse?: unknown[];
  /** Raw bytes, sent as they are. */
  raw?: Buffer;
  /** Close the connection without answering. */
  hangUp?: boolean;
}

export type Route = (req: FakeRequest) => FakeResponse | undefined;

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1']);

export class FakeNetwork {
  private server!: http.Server;
  port = 0;
  readonly seen: FakeRequest[] = [];
  private routes: Route[] = [];
  private restore: (() => void)[] = [];

  /** A fake answer for the requests it returns one for. Later routes are tried first. */
  route(fn: Route): void {
    this.routes.unshift(fn);
  }

  clearRoutes(): void {
    this.routes = [];
    this.seen.length = 0;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => this.answer(req, Buffer.concat(parts), res));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
    this.redirect();
  }

  private answer(req: http.IncomingMessage, body: Buffer, res: http.ServerResponse): void {
    const fake: FakeRequest = {
      method: req.method ?? 'GET',
      host: String(req.headers.host ?? '').replace(/:\d+$/, ''),
      path: req.url ?? '/',
      headers: req.headers,
      body,
      json: () => JSON.parse(body.toString('utf8') || 'null'),
    };
    this.seen.push(fake);
    let out: FakeResponse | undefined;
    for (const r of this.routes) {
      out = r(fake);
      if (out) break;
    }
    if (!out) out = { status: 599, json: { error: { code: 'no_fake_route' } } };
    if (out.hangUp) {
      req.socket.destroy();
      return;
    }
    const headers: Record<string, string> = Object.fromEntries(Object.entries(out.headers ?? {}).filter((e): e is [string, string] => e[1] !== undefined));
    if (out.sse) {
      res.writeHead(out.status ?? 200, { 'content-type': 'text/event-stream', ...headers });
      let i = 0;
      const next = () => {
        if (i >= out!.sse!.length) return res.end();
        const event = out!.sse![i++] as any;
        const name = typeof event?.type === 'string' ? `event: ${event.type}\n` : '';
        res.write(`${name}data: ${JSON.stringify(event)}\n\n`);
        setTimeout(next, 2);
      };
      next();
      return;
    }
    if (out.raw) {
      res.writeHead(out.status ?? 200, headers);
      res.end(out.raw);
      return;
    }
    const text = Buffer.from(JSON.stringify(out.json ?? {}));
    const gzip = String(req.headers['accept-encoding'] ?? '').includes('gzip');
    res.writeHead(out.status ?? 200, {
      'content-type': 'application/json',
      ...(gzip ? { 'content-encoding': 'gzip' } : {}),
      ...headers,
    });
    res.end(gzip ? zlib.gzipSync(text) : text);
  }

  private redirect(): void {
    const port = this.port;
    const realTls = tls.connect;
    const realNet = net.connect;
    const realCreate = net.createConnection;
    const local = (host: unknown) => typeof host === 'string' && LOCAL.has(host);
    const toFake = (secure: boolean) => {
      const socket = realNet.call(net, { port, host: '127.0.0.1' } as any) as net.Socket & { alpnProtocol?: string | false; encrypted?: boolean; authorized?: boolean };
      if (secure) {
        socket.alpnProtocol = false;
        socket.authorized = true;
        socket.once('connect', () => process.nextTick(() => socket.emit('secureConnect')));
      }
      return socket;
    };
    (tls as any).connect = function (...args: any[]) {
      const opts = typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
      if (local(opts.host ?? opts.servername)) return (realTls as any).apply(tls, args);
      const socket = toFake(true);
      const cb = args.find((a) => typeof a === 'function');
      if (cb) socket.once('secureConnect', cb);
      return socket;
    };
    const netConnect = (real: any) =>
      function (...args: any[]) {
        const opts = typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
        if (opts.path || local(opts.host ?? 'localhost')) return real.apply(net, args);
        const socket = toFake(false);
        const cb = args.find((a) => typeof a === 'function');
        if (cb) socket.once('connect', cb);
        return socket;
      };
    (net as any).connect = netConnect(realNet);
    (net as any).createConnection = netConnect(realCreate);
    this.restore.push(() => {
      (tls as any).connect = realTls;
      (net as any).connect = realNet;
      (net as any).createConnection = realCreate;
    });
  }

  async stop(): Promise<void> {
    for (const r of this.restore) r();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

/** The ingest server's stand-in: keeps every batch it's sent. */
export class Catcher {
  private server!: http.Server;
  port = 0;
  readonly batches: any[] = [];
  readonly keys: string[] = [];
  status = 200;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        try {
          const raw = Buffer.concat(parts);
          const text = req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
          if (this.status === 200) {
            this.batches.push(JSON.parse(text));
            this.keys.push(String(req.headers.authorization ?? ''));
          }
        } catch {
          // a broken batch is a failed test elsewhere
        }
        res.writeHead(this.status, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
  }

  dsn(key = 'test-key'): string {
    return `http://${key}@127.0.0.1:${this.port}`;
  }

  records(key?: string): any[] {
    return this.batches.flatMap((b, i) => (key === undefined || this.keys[i] === `Bearer ${key}` ? b.records : []));
  }

  clear(): void {
    this.batches.length = 0;
    this.keys.length = 0;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Waits until the library has read what it's reading (answers read beside the app finish a moment later). */
export async function settle(ms = 60): Promise<void> {
  await sleep(ms);
}
