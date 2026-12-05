// Where the library says what went wrong: console.warn by default, or the logger init() was given.
// Never throws: a broken logger can't break the app either.

export interface Logger {
  warn(message: string, ...rest: unknown[]): void;
  debug?(message: string, ...rest: unknown[]): void;
}

let logger: Logger = console;
const said = new Set<string>();

export function setLogger(next: Logger | undefined): void {
  logger = next ?? console;
}

export function warn(message: string, ...rest: unknown[]): void {
  try {
    logger.warn(`inference-tracker: ${message}`, ...rest);
  } catch {
    // nothing to do
  }
}

/** Says it once per process (a missing key, a package attached late): the log isn't flooded per call. */
export function warnOnce(key: string, message: string, ...rest: unknown[]): void {
  if (said.has(key)) return;
  said.add(key);
  warn(message, ...rest);
}

export function debug(message: string, ...rest: unknown[]): void {
  try {
    logger.debug?.(`inference-tracker: ${message}`, ...rest);
  } catch {
    // nothing to do
  }
}

/** Unsent records, one JSON line each, so they can be recovered from the logs. */
export function unsent(wire: object): void {
  try {
    logger.warn(`inference_tracker.unsent ${JSON.stringify(wire)}`);
  } catch {
    // nothing to do
  }
}
