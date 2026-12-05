// AWS event stream frames, as Bedrock's streaming answers send them (with real CRCs: the AWS SDK checks them).

import zlib from 'node:zlib';

function header(name: string, value: string): Buffer {
  const n = Buffer.from(name);
  const v = Buffer.from(value);
  const out = Buffer.alloc(1 + n.length + 1 + 2 + v.length);
  out.writeUInt8(n.length, 0);
  n.copy(out, 1);
  out.writeUInt8(7, 1 + n.length);
  out.writeUInt16BE(v.length, 2 + n.length);
  v.copy(out, 4 + n.length);
  return out;
}

export function frame(headers: Record<string, string>, payload: unknown): Buffer {
  const h = Buffer.concat(Object.entries(headers).map(([k, v]) => header(k, v)));
  const p = Buffer.from(JSON.stringify(payload));
  const total = 12 + h.length + p.length + 4;
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(h.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(zlib.crc32(prelude) >>> 0, 0);
  const body = Buffer.concat([prelude, preludeCrc, h, p]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0, 0);
  return Buffer.concat([body, crc]);
}

/** A Bedrock invoke-with-response-stream answer carrying these Anthropic stream events. */
export function bedrockChunks(events: unknown[]): Buffer {
  return Buffer.concat(
    events.map((e) =>
      frame(
        { ':event-type': 'chunk', ':content-type': 'application/json', ':message-type': 'event' },
        { bytes: Buffer.from(JSON.stringify(e)).toString('base64'), p: 'abc' },
      ),
    ),
  );
}

/** A Bedrock converse-stream answer: these events, by type. */
export function converseEvents(events: [string, unknown][]): Buffer {
  return Buffer.concat(events.map(([type, e]) => frame({ ':event-type': type, ':content-type': 'application/json', ':message-type': 'event' }, e)));
}
