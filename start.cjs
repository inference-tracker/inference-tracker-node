// start.js for `node --require inference-tracker-node/start`.

try {
  if (process.env.INFERENCE_TRACKER_DSN && process.env.INFERENCE_TRACKER_DSN.trim()) require('./dist/index.cjs').init();
} catch (error) {
  console.warn(`inference-tracker: could not start; calls won't be recorded (${(error && error.message) || error})`);
}
