// node --import inference-tracker-node/start: the packed library in an app of its own that has no line about it.

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Catcher } from './harness.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const app = mkdtempSync(path.join(tmpdir(), 'tracker-start-'));
const catcher = new Catcher();
let provider: http.Server;

beforeAll(async () => {
  execFileSync('npm', ['run', 'build', '--silent'], { cwd: root, stdio: 'ignore' });
  mkdirSync(path.join(app, 'node_modules'));
  symlinkSync(root, path.join(app, 'node_modules', 'inference-tracker-node'), 'dir');
  // The app: a TypeSafe call (a plain fetch), sent to a stand-in by way of its own dispatcher-free redirect.
  const lines = `
    const answer = await fetch('https://api.typesafe.ai/v1/systemone', { method: 'POST', body: JSON.stringify({ model: 'one' }) }).catch((e) => e.name);
    console.log(process.argv.slice(2).join(','), typeof answer);
  `;
  writeFileSync(path.join(app, 'app.mjs'), lines);
  writeFileSync(path.join(app, 'app.cjs'), `(async () => {${lines}})()`);
  await catcher.start();
  provider = http.createServer((_req, res) => res.end('{}'));
  await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
}, 60_000);

afterAll(async () => {
  provider.close();
  await catcher.stop();
  rmSync(app, { recursive: true, force: true });
});
beforeEach(() => catcher.clear());

/** Runs node there. Every name but localhost resolves to nothing: no request leaves the machine. */
function run(args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  writeFileSync(path.join(app, 'offline.cjs'), `const dns = require('node:dns'); const real = dns.lookup; dns.lookup = (host, o, cb) => (host === '127.0.0.1' || host === 'localhost' ? real(host, o, cb) : (cb ?? o)(Object.assign(new Error('offline'), { code: 'ENOTFOUND' })));`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INFERENCE_TRACKER') && k !== 'NODE_OPTIONS'));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--require', './offline.cjs', ...args], { cwd: app, env: { ...clean, ...env } as NodeJS.ProcessEnv });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });
}

describe('inference-tracker-node/start', () => {
  it('tracks an app that has no line about it, as an import, a require or an option for every process', async () => {
    const dsn = { INFERENCE_TRACKER_DSN: catcher.dsn() };
    const [imported, required, option] = await Promise.all([
      run(['--import', 'inference-tracker-node/start', 'app.mjs', 'a b'], dsn),
      run(['--require', 'inference-tracker-node/start', 'app.cjs'], dsn),
      run(['app.mjs'], { ...dsn, NODE_OPTIONS: '--import inference-tracker-node/start' }),
    ]);
    expect(imported).toEqual({ code: 0, out: 'a b string', err: '' });
    expect([required.code, option.code, required.err, option.err]).toEqual([0, 0, '', '']);
    expect(catcher.records().map((r) => [r['gen_ai.provider.name'], r['gen_ai.request.model'], r['error.type']])).toEqual(Array(3).fill(['typesafe', 'one', 'ENOTFOUND']));
  });

  it('without the string nothing is on and nothing is said; with a bad one the app still runs', async () => {
    const [none, bad] = await Promise.all([run(['--import', 'inference-tracker-node/start', 'app.mjs'], {}), run(['--import', 'inference-tracker-node/start', 'app.mjs'], { INFERENCE_TRACKER_DSN: 'nonsense' })]);
    expect(none).toEqual({ code: 0, out: 'string', err: '' });
    expect(bad.code).toBe(0);
    expect(bad.err).toContain("isn't a https://<key>@<host> string");
    expect(catcher.records()).toEqual([]);
  });
});
