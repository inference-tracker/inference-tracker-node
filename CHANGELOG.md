# Changelog

## 0.3.0

- `context()` takes `runId` (`taskId` still works), `feature` and the app's own `properties`; and `customerId`,
  the company a user belongs to, and `groupId`, the longer job or conversation a run is part of.
- `node --import inference-tracker-node/start` turns tracking on with no line in the app. It reads
  `INFERENCE_TRACKER_DSN`, and does nothing without it.
- `express()`, `hono()` and `route()` give every request a run of its own and its signed-in user; `setUser()` says who
  it is where sign-in is checked.
- `output()` records what a run made, and whether it reached the user.
- `init(DSN, { content: true })` or `INFERENCE_TRACKER_CONTENT=1` keeps what was sent and what came back, up to 64 KB
  each, without files, headers or keys. Off by default.
- Anthropic: message batches, the API through AWS and Google Cloud, and Bedrock's Anthropic route are recorded. A
  compaction's tokens are counted, and a model the advisor tool asked is a call of its own.
- Claude Agent SDK on Bedrock: a session's totals no longer count recorded calls again.

## 0.2.0

- RunPod, Modal, eachlabs and Pruna are recorded.
- A failed call carries its error message.
