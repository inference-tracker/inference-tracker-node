// Tracking without a line in the app:
//
//     INFERENCE_TRACKER_DSN="https://<key>@<host>" node --import inference-tracker-node/start server.js
//
// or, where the command isn't yours (next start, npm scripts), NODE_OPTIONS="--import inference-tracker-node/start".
// Loaded before the app, so every AI client is tracked from its first call. Without INFERENCE_TRACKER_DSN nothing is
// turned on, and the app starts whatever happens here.

try {
  if (process.env.INFERENCE_TRACKER_DSN?.trim()) {
    const { init } = await import('./dist/index.js');
    init();
  }
} catch (error) {
  console.warn(`inference-tracker: could not start; calls won't be recorded (${error?.message ?? error})`);
}
