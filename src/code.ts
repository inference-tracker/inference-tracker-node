// Which of the app's functions made a call: the record's "code.functions", nearest first.
//
//     ["modules.support.replyWriter.jsonCall", "modules.support.ingest.runIngest"]
//
// The chain is how the product tells calls apart, so names never need to be written in the code. Only the app's
// own code counts: Node's internals, installed packages (node_modules, the provider SDKs among them) and this
// library are skipped. Each frame is "module.function", the module being the file's path from the working
// directory without its extension and without a first src/, dist/, build/, lib/ or out/ folder (so the
// TypeScript source and its compiled output give the same names), with dots for slashes. Never a full path,
// which differs per machine. Awaited callers show too, from V8's async stack traces.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEPTH = 5;
const LIMIT = 60; // stack frames looked at
const FRAME = /^\s*at (?:async )?(?:(.+?) \()?(.+?):\d+:\d+\)?\s*$/;
const BUILD_DIR = /^(?:src|dist|build|lib|out)\//;
const EXTENSION = /\.(?:[cm]?[jt]sx?)$/;

const known = new Map<string, string | null>(); // file → module name, or null when it isn't the app's
const here = ownDirectory();

function ownDirectory(): string | null {
  try {
    const holder: { stack?: string } = {};
    Error.captureStackTrace(holder);
    for (const line of (holder.stack ?? '').split('\n').slice(1)) {
      const m = FRAME.exec(line);
      if (m) return path.dirname(toPath(m[2]));
    }
  } catch {
    // no own directory: nothing of ours is skipped by path, only node_modules
  }
  return null;
}

function toPath(location: string): string {
  return location.startsWith('file://') ? fileURLToPath(location) : location;
}

function moduleOf(file: string): string | null {
  const seen = known.get(file);
  if (seen !== undefined) return seen;
  let name: string | null = null;
  try {
    const full = toPath(file);
    const app =
      full.length > 0 &&
      !full.startsWith('node:') &&
      !full.includes(`${path.sep}node_modules${path.sep}`) &&
      !full.includes('/node_modules/') &&
      path.isAbsolute(full) &&
      (here === null || !full.startsWith(here + path.sep));
    if (app) {
      let rel = path.relative(process.cwd(), full).split(path.sep).join('/');
      rel = rel.replace(/^(?:\.\.\/)+/, '').replace(EXTENSION, '').replace(BUILD_DIR, '');
      name = rel.split('/').filter(Boolean).join('.') || null;
    }
  } catch {
    name = null;
  }
  if (known.size > 10_000) known.clear();
  known.set(file, name);
  return name;
}

function functionName(raw: string | undefined): string {
  if (!raw) return '<anonymous>';
  let name = raw.replace(/^new /, '').replace(/ \[as [^\]]+\]$/, '');
  name = name.replace(/^(?:Object|Function|Module)\./, '');
  return name || '<anonymous>';
}

/** The app's functions on the current stack, nearest first. Never throws. */
export function functions(depth: number = DEPTH): string[] {
  const out: string[] = [];
  try {
    const before = Error.stackTraceLimit;
    const holder: { stack?: string } = {};
    try {
      Error.stackTraceLimit = LIMIT;
      Error.captureStackTrace(holder, functions);
    } finally {
      Error.stackTraceLimit = before;
    }
    for (const line of (holder.stack ?? '').split('\n').slice(1)) {
      if (out.length >= depth) break;
      const m = FRAME.exec(line);
      if (!m) continue;
      const module = moduleOf(m[2]);
      if (module === null) continue;
      out.push(`${module}.${functionName(m[1])}`.slice(0, 300));
    }
  } catch {
    return out;
  }
  return out;
}
