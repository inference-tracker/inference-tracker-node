# inference-tracker-node

Per-user inference cost for AI apps, in Node.

A small library that records each inference call (each call to an AI model) where the app makes it: who it was
for, which provider and model, the provider's request id, the usage the answer reports, and how long it took. The
provider's bill says how much was spent; the record says who it was for. It reads what is useful for that, not
the whole input or output: prompts, images and outputs aren't read for their own sake. A failed call keeps its
error message, as the provider wrote it, which may quote what was sent (a refusal can repeat the prompt).

It sends the same records as the Python library, [inference-tracker](https://github.com/inference-tracker/inference-tracker),
to the same place, with the same connection string. Node 20 or newer (22.12 or newer
for everything below), no other packages needed.

## Setup

```
npm install inference-tracker-node
```

Then, first thing in the app's entry file, before the AI SDKs are imported:

```ts
import * as inferenceTracker from 'inference-tracker-node';

inferenceTracker.init('https://<key>@<host>', { environment: 'prod', repo: 'acme/photos-api' });
```

That's all: every call to a provider below is recorded, whichever SDK makes it (openai, @anthropic-ai/sdk and
its Bedrock and Foundry versions, @google/genai, @fal-ai/client, runpod-sdk, the Vercel AI SDK, the AWS SDK, plain
`fetch`), wherever and whenever the client is made. Nothing to wrap (except Modal's SDK, below).

The key can only send records, so it may be written in the code of a private repo. Set `INFERENCE_TRACKER_DSN`
to replace the whole string without changing the code (a public repo sets it there and calls `init()` with
nothing). Without a string nothing is sent and every call below does nothing: nothing is hooked, no answer is
read, no body parsed. `INFERENCE_TRACKER_ENVIRONMENT` and `INFERENCE_TRACKER_REPO` fill in the environment and
the repo (`owner/name`, the GitHub repository this code lives in) when they aren't passed.

`init()` can be called again with the same values: it does nothing. So it can sit at the top of every entry point
(a server, a worker, a script).

### Where to call init()

- **A server (Express, Fastify, Nest, Cloud Run, a worker):** the first line of the entry file. In CommonJS
  output (tsc with `"module": "commonjs"`), a first `import './tracking'` that calls `init()` runs before the
  imports after it. In ESM, imports run before the file's own code, so put `init()` in its own module and import
  it first, or start Node with `--import` (below), with no line in the app.
- **Next.js:** in `instrumentation.ts`:

  ```ts
  export async function register() {
    if (process.env.NEXT_RUNTIME === 'nodejs') {
      const { init } = await import('inference-tracker-node');
      init(process.env.INFERENCE_TRACKER_DSN, { repo: 'acme/web' });
    }
  }
  ```

  The Edge runtime isn't recorded.

### With no line in the app

```
INFERENCE_TRACKER_DSN="https://<key>@<host>" node --import inference-tracker-node/start server.js
```

It's `init()` with what the environment says, before the app's first line. Where the command isn't yours to change,
set `NODE_OPTIONS="--import inference-tracker-node/start"`. `--require inference-tracker-node/start` does the same
for CommonJS. Without `INFERENCE_TRACKER_DSN` nothing is turned on, and the app starts whatever happens there.

A client made before `init()` (an SDK client made at import, fal's default client) is still recorded: its
requests are seen through Node's own diagnostics channels. On Node 22 those don't show `fetch`'s answer, so such
a call is recorded without its usage (a warning says so once); moving `init()` first fixes that, and so does
passing `fetch: inferenceTracker.wrapFetch(fetch)` to the client.

### Serverless

Records are sent in the background every few seconds. Some hosts freeze the process as soon as the response is
sent (Vercel functions, Lambda, Cloud Functions, Cloud Run without always-on CPU). There, send them before the
response ends:

```ts
init(DSN, { background: false });

// a handler
await inferenceTracker.context({ userId, flush: true }, () => handle(req));
```

Or, where the host lets work run after the response (Next.js `after()`, Vercel's `waitUntil()`):

```ts
import { after } from 'next/server';
after(() => inferenceTracker.flush());
```

That flush runs in your request, so it is kept short:

- Only the outermost `context({ flush: true })` block flushes; blocks inside it don't.
- It gives up after `flushTimeout` seconds (1 by default), and never waits on a busy ingest server (a 429, a
  Retry-After, a retry): records that didn't go stay queued and go with the next flush.
- After a flush that didn't get everything through, flushes are skipped for `flushPause` seconds (60 by default),
  so a slow or down server costs one request a second, not every request.

The background sender, and `shutdown()`, still retry with growing waits. When the event loop runs out, what's
left is sent before the process exits. No signal handler is added: call `await inferenceTracker.shutdown()` in
your own SIGTERM handler if you have one.

## Who a call is for

Say who the work is for and what it does where it starts. Every call inside the block, and everything it awaits,
gets them:

```ts
await inferenceTracker.context({ userId: user.id, feature: 'review-contract', runId: job.id }, () => runJob(job));
```

A run is one use of a feature: one contract reviewed. `feature` and `runId` are new in 0.3; before that `runId`
was called `taskId`, which still works.

Anything else worth grouping or filtering by goes in `properties`, with names you choose:

```ts
await inferenceTracker.context({ properties: { contract_type: 'NDA', pages: 12 } }, () => review(contract));
```

Values are text, numbers, true or false (up to 50, text cut to 256 characters); lists and objects are left out.
Don't put anything secret in them.

Blocks nest: an inner one adds to the outer one, properties included; the same name replaces the outer value. Other values: `callName` (a short name for what the call is
for), and `parentProvider` with `parentRequestId` for a call made by another call (the server walks up to the
user and run). Values longer than 256 characters are cut.

The app's functions that made the call (`code.functions`, nearest first, from the stack) go with each call that
the app awaits directly. They say where a call comes from when no user or run does.

### The user, from sign-in

In a web app, one line gives every request a run of its own and its signed-in user:

```ts
app.use(inferenceTracker.express());                       // Express 4 and 5, before the routes
app.use(inferenceTracker.hono());                          // Hono
export const POST = inferenceTracker.route(handler);       // a Next.js route handler, or any function
```

The user is who the framework says is signed in: `req.user`, `req.auth` or the session's user in Express,
`c.get('user')` or the JWT's `sub` in Hono. It's read when the first call is made, so it doesn't matter which comes
first. Where that isn't enough, say it where sign-in is checked, or pass a function given the request (it may be async):

```ts
inferenceTracker.setUser(user.id, { customerId: user.organizationId });

export const POST = inferenceTracker.route(handler, { user: async () => (await auth())?.userId });
```

`customerId` is the company or account the user belongs to; `context({ customerId, groupId })` takes it too, with
`groupId` for the longer job or conversation the run is part of.

A route names its feature. Without one its calls have none: a name is never made up from the address.

```ts
app.post('/contracts/:id/review', inferenceTracker.express({ feature: 'review-contract' }), review);
export const POST = inferenceTracker.route(review, { feature: 'review-contract' });
```

What `context()` sets inside a request wins over the request's. `route()` also sends the records in time where the
host freezes the function: with the host's `waitUntil()` on Vercel, else before the answer with `background: false`.

## What a run made

```ts
inferenceTracker.output('photo_2', { type: 'image', url: photo.url, delivered: true });
inferenceTracker.output('answer', { text: answer });
inferenceTracker.output('photo_3', { type: 'image', url: photo.url, delivered: false }); // made, but never shown
```

The first argument is your own id for the result, one that never changes. The run is the current one, or `runId`.
`type` is `text`, `image`, `video`, `audio` or `file`. A file is its address (`https://`, up to 4,000 characters),
never its bytes; a text is sent up to 64 KB. `delivered` says whether it reached the user: leave it out if the app can't
tell. Sending again for the same id updates it: what's left out stays. `createdAt` is a `Date`, or seconds since 1970.

## What was sent and what came back

Off by default. To keep each call's input and output on its record:

```ts
init(DSN, { content: true }); // or INFERENCE_TRACKER_CONTENT=1
```

`INFERENCE_TRACKER_CONTENT=0` turns it off again whatever the code says. Each side is kept up to 64 KB, the longest
texts losing their middle first. Files are left out, with a note of their type and size
(`[file left out: image/png, 1200000 bytes]`). Headers are never read, and keys and passwords are taken out. A record
written to the log because it couldn't be sent has no content.

## Two projects in one app

Some calls can go to another project, with that project's key:

```ts
init(DSN, { projects: { support: SUPPORT_DSN } });

await inferenceTracker.context({ project: 'support', userId: ticket.customerId }, () => draftReply(ticket));
```

`INFERENCE_TRACKER_DSN_SUPPORT` (the name in capitals, other characters as `_`) replaces the string passed for
that project. A call in a project without a string is not sent at all, never with another project's key; the
log says so once.

## Calls no hook sees

```ts
inferenceTracker.record({ provider: 'acme-ai', model: 'v2', requestId, units: { images: 4 }, settings: { resolution: '1080p' } });
```

A long call is a `phase: 'start'` record when it's submitted and a `phase: 'finish'` record with the same
`requestId` when it ends.

### fal webhooks

A fal request submitted with a webhook is finished by the webhook, so record the finish there:

```ts
app.post('/hooks/fal', (req, res) => {
  inferenceTracker.fal.webhook(req.body);
  ...
});
```

### RunPod

Jobs sent to serverless endpoints (`api.runpod.ai/v2/<endpoint id>/...`) are recorded by `init()`, with runpod-sdk
(`endpoint.run`, `runSync`, `status`, `statusSync`, `stream`, `cancel`) or plain `fetch`. A job sent to `/run` is a
start with RunPod's job id, and the status answer that says it ended (`COMPLETED`, `FAILED`, `TIMED_OUT`,
`CANCELLED`) is the finish; `/cancel` finishes it too. A `/runsync` answered with the result is one record. The
model is the endpoint id; the finish keeps `delay_seconds` and `execution_seconds`. A job sent from another
process and seen ended here gets its finish here, once. Jobs answered to a webhook:

```ts
inferenceTracker.runpod.webhook(req.body);
```

In a worker of your own, `inferenceTracker.runpod.inside(job, () => work(job), { end: true })` makes the job the
parent of the calls `work` makes, and with `end: true` records the job's end there (for jobs whose sender never
asks how they ended). The OpenAI-compatible route (an OpenAI client with
`baseURL: 'https://api.runpod.ai/v2/<endpoint id>/openai/v1'`) is recorded as provider `runpod`, with the model as
sent and the endpoint id in the settings.

### Modal

Web endpoints (`*.modal.run`) are recorded by `init()`: one record per call, with Modal's function call id. The
model is the host's label; name your apps once so it reads `<app>/<function>`:

```ts
inferenceTracker.modal.apps(['video-app']);
```

Modal's JavaScript SDK (`modal`) talks to Modal over gRPC, which no hook sees: wrap its functions.

```ts
const generate = await inferenceTracker.modal.fromName(modal, 'video-app', 'generate'); // or modal.track(fn, 'video-app/generate')
await generate.remote([args]);             // one record, timing only (Modal gives no call id here)
const call = await generate.spawn([args]); // a start with the fc- call id; call.get() or call.cancel() is the finish
```

### The Claude Agent SDK

The Agent SDK runs Claude Code in a child process, where no hook sees its calls. Wrap its `query`:

```ts
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
const query = inferenceTracker.claudeAgent.track(sdkQuery);
```

With `includePartialMessages: true` each model round trip is one record, with the message id. The result's
totals cover the rest (subagents, compaction), when where they started is known: a new session, or one this
process saw the last result of. The provider comes from the child's environment (`CLAUDE_CODE_USE_BEDROCK`,
`_VERTEX`, `_FOUNDRY`, else Anthropic's API).

## What is recorded

| Provider | Calls | Usage |
| --- | --- | --- |
| OpenAI, Azure OpenAI (`openai`, `azure.ai.openai`) | Responses, Chat Completions, Embeddings, Images (also on Vertex's OpenAI-compatible endpoint) | tokens in and out by kind, cached, reasoning, images |
| Anthropic's API (also through AWS and Google Cloud), Bedrock, Claude on Foundry and Vertex (`anthropic`, `aws.bedrock`, `azure.ai.openai`, `gcp.vertex_ai`) | Messages, streamed or not; message batches, one record per message when the app reads the results; Bedrock InvokeModel and Converse | all of the input, cache reads and writes (1-hour writes apart), output, web searches |
| Gemini on Vertex and the Gemini API (`gcp.vertex_ai`, `gcp.gemini`) | generateContent, streams, embeddings, Imagen, Veo | tokens by kind (text, image, audio, video), thinking, images, videos and seconds of video |
| fal (`fal`) | queue submit, status, result and cancel; `fal.run`; webhooks | inference seconds, billable units |
| Higgsfield (`higgsfield`) | submit and status | none reported: the settings that set the price |
| TypeSafe (`typesafe`) | systemOne | tokens in and out |
| RunPod serverless (`runpod`) | `/run`, `/runsync`, status, cancel; webhooks; the OpenAI-compatible route | seconds in the queue and on a worker; tokens on the OpenAI route |
| Modal (`modal`) | web endpoints; the JavaScript SDK's `remote()` and `spawn()` (wrapped) | time only: Modal bills machine time by app |
| eachlabs (`eachlabs`) | prediction create and poll | cost as eachlabs reports it, billed seconds, counts of reference media |
| Pruna (`pruna`) | prediction submit, poll, Try-Sync | none reported: the settings and counts of reference media |

Settings that change the price are copied by name (resolution, duration, reasoning effort, service tier, the
Azure resource, the AWS region, the GCP project, the first and last characters of a long API key...), never the
call's whole input unless the app asks for content (above). A failed call has an error type (a code: `http_429`, `content_filter`, `ECONNRESET`) and an
error message (why it failed, as the provider or the error said it, cut to 2,000 characters). A call the app
stopped waiting for (aborted, timed out) is `cancelled`, without a message: the provider may still run and bill
it. `inferenceTracker.errorMessage(error)` gives the same message for a record made by hand
(`record({ ..., status: 'error', errorMessage })`).

Not recorded: the Edge runtime, Vercel's AI Gateway (`model: 'openai/gpt-5'` strings without a provider package),
the OpenAI Agents SDK's trace uploads (not calls), a RunPod pod's own address (`<pod>-<port>.proxy.runpod.net`),
and requests made from another process (use `record()` there).

## How it works

It watches HTTP, not SDKs. `init()`:

- wraps `globalThis.fetch`, reading a copy of each provider answer beside the app (the SDKs that use `fetch`);
- listens to Node's `http` diagnostics channels, which report each request the `http` module makes, and reads
  the answer's bytes as they arrive (openai 4 through node-fetch, the AWS SDK, axios, Google's auth library);
- listens to undici's diagnostics channels, for `fetch` functions kept from before `init()`.

Only requests to the providers' own addresses are followed; anything else passes untouched. The app gets every
byte as before, in the same order and at the same time. Nothing the library does can throw into the app: a
failure is a line in the log and a missing record.

Patching SDK classes breaks when a bundler or package manager makes two copies of an SDK; OpenTelemetry
instrumentation needs its own setup and records prompts unless told not to. HTTP is the one place every SDK goes through.

## License

Apache 2.0.
