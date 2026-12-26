// inference-tracker-node: records each AI call a Node app makes, with the user, feature and run it was for.
//
//     import * as inferenceTracker from 'inference-tracker-node';
//
//     inferenceTracker.init('https://<key>@<host>', { environment: 'prod', repo: 'acme/photos-api' });
//
//     await inferenceTracker.context({ userId: req.user.id, feature: 'review-contract', runId: job.id }, () => handle(req));
//
// What a call was for and what it used, not its input or output (unless init() is given content: true); a failed call
// keeps its error message. Without a
// key nothing is sent and nothing is read.

import { webhook, WORKFLOW_ENVELOPE_HEADER } from './providers/fal.js';
import { track } from './providers/claude-agent.js';
import { apps as modalApps, fromName as modalFromName, track as modalTrack } from './providers/modal.js';
import { inside as runpodInside, webhook as runpodWebhook } from './providers/runpod.js';

export { init, record, flush, shutdown, active, parseDsn, type InitOptions } from './client.js';
export { context, current, setUser, type Context, type ContextOptions, type Properties } from './context.js';
export { express, hono, route, type RequestOptions } from './web.js';
export { output, type OutputOptions, type OutputType } from './output.js';
export { wrapFetch } from './http/fetch.js';
export { errorMessage, type RecordInput, type Phase, type Status } from './record.js';
export { VERSION } from './version.js';

/** fal: the finish of a call whose result went to a webhook, and the header that asks for a workflow's steps. */
export const fal = { webhook, WORKFLOW_ENVELOPE_HEADER };

/** The Claude Agent SDK, whose model calls leave from a child process: wrap its query function. */
export const claudeAgent = { track };

/** RunPod: the finish of a job whose result went to a webhook, and a worker's job as the parent of its calls. */
export const runpod = { webhook: runpodWebhook, inside: runpodInside };

/** Modal: names the apps behind web endpoints, and wraps the JavaScript SDK's functions (its calls go over gRPC). */
export const modal = { apps: modalApps, track: modalTrack, fromName: modalFromName };
