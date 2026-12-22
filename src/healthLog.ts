// What the package saw while it ran, for the checks in
// `@absolutejs/errors/health`: saving issues, events from browsers, alerts,
// source maps, the other places errors are sent to, and how many there are.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No messages, stacks, projects or
// other content of a captured error are kept.

export type ErrorsHealthSeries =
  | "alerts"
  | "capture"
  | "ingest"
  | "maps"
  | "sinks"
  | "storage"
  /** Browser errors no drainer has collected yet. */
  | "waiting";

/** A failure's meaning. Refused credentials last until someone acts. */
export type ErrorsFailureKind =
  | "credentials"
  | "busy"
  | "timeout"
  | "down"
  /** The database tables are missing or out of date. Lasts, as above. */
  | "not-set-up"
  | "rejected"
  /** Writes keep colliding (serialization failures, deadlocks). */
  | "conflict"
  /** The database is out of disk space. */
  | "full"
  /** It answered with data the package can't use (a corrupt row). */
  | "invalid"
  /** The database only accepts reads (a replica, or read-only mode). */
  | "readonly"
  | "error";

export type ErrorsHealthEvent = {
  at: number;
  /** The part, so each is judged by itself. Never a project. */
  key: string;
  kind: ErrorsFailureKind | "success";
  ok: boolean;
};

export type ErrorsHealthCounts = { failed: number; ok: number };
/** Where errors come from. */
export type ErrorsOrigin = "browser" | "server";

type ErrorsHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, ErrorsHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<ErrorsHealthSeries, ErrorsHealthEvent[]>;
  waiting: Map<symbol, { series: ErrorsHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const KEPT = "kept:errors";
const STATE = Symbol.for("@absolutejs/errors/health-log");

const isLog = (value: unknown): value is ErrorsHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "counts") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: ErrorsHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (
  name: string,
  added: Partial<ErrorsHealthCounts>,
  when: number,
) => {
  const minutes = log.counts.get(name) ?? new Map();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: ErrorsHealthSeries, event: ErrorsHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordErrorsSuccess = (
  series: ErrorsHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordErrorsProblem = (
  series: ErrorsHealthSeries,
  key: string,
  kind: ErrorsFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

/** Errors that were saved, or never will be. */
export const recordKeptErrors = (
  kept: number,
  lost: number,
  when = Date.now(),
) => count(KEPT, { failed: lost, ok: kept }, when);

const DROPPED = "dropped:browser";
const SENDS = "sends:browser";

/** What a browser said it couldn't deliver, with the batch that did arrive:
 *  events it dropped, and sends that failed before this one. */
export const recordBrowserDelivery = (
  dropped: number,
  failedSends: number,
  when = Date.now(),
) => {
  if (dropped > 0) count(DROPPED, { failed: dropped }, when);
  count(SENDS, { failed: failedSends, ok: 1 }, when);
};

export const browserDroppedSince = (since: number) =>
  countsSince(DROPPED, since).failed;
export const browserSendsSince = (since: number) => countsSince(SENDS, since);

/** Errors that happened, saved or not. */
export const recordSeenErrors = (
  origin: ErrorsOrigin,
  seen = 1,
  when = Date.now(),
) => count(`seen:${origin}`, { ok: seen }, when);

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
/* Typed failures wrap the driver's error, so the reason is a few causes down. */
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);

  return chain;
};

const FAILURE_KINDS: ReadonlySet<string> = new Set<ErrorsFailureKind>([
  "busy",
  "conflict",
  "credentials",
  "down",
  "error",
  "full",
  "invalid",
  "not-set-up",
  "readonly",
  "rejected",
  "timeout",
]);

/** The property a package sets on an error (or its cause) to say what kind of
 *  failure it is, when only the package knows: a corrupt stored row is
 *  "invalid". */
export const ERRORS_FAILURE = "errorsFailure";

/**
 * An error that says its kind, for a store adapter to throw (or pass as
 * `cause`). Only the name and the kind are read; the message never reaches the
 * log.
 */
export const errorsFailure = (
  kind: ErrorsFailureKind,
  message = "Errors storage failed",
  options: { cause?: unknown; name?: string } = {},
): Error & { errorsFailure: ErrorsFailureKind } => {
  const error = new Error(
    message,
    options.cause === undefined ? undefined : { cause: options.cause },
  );
  if (options.name) error.name = options.name;
  return Object.assign(error, { errorsFailure: kind });
};

const kindOf = (error: unknown): ErrorsFailureKind => {
  const hinted = read(error, ERRORS_FAILURE);
  if (typeof hinted === "string" && FAILURE_KINDS.has(hinted))
    return hinted as ErrorsFailureKind;
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  const state = String(read(error, "errno") ?? read(error, "code") ?? "");
  if (
    /^(?:3F000|42703|42P01)$/u.test(state) ||
    /relation .* does not exist|no such table/iu.test(text)
  )
    return "not-set-up";
  if (
    status === 401 ||
    status === 403 ||
    /^(?:28\w{3}|42501)$/u.test(state) ||
    /password authentication failed|permission denied|unauthori[sz]ed/iu.test(
      text,
    )
  )
    return "credentials";
  if (state === "25006" || /read-only transaction/iu.test(text))
    return "readonly";
  if (state === "53100" || /ENOSPC|disk full|No space left/iu.test(text))
    return "full";
  if (/^(?:40001|40P01)$/u.test(state)) return "conflict";
  if (
    status === 429 ||
    /^53\w{3}$/u.test(state) ||
    /rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
  )
    return "busy";
  if (
    status === 408 ||
    state === "57014" ||
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /^(?:08|57P)/u.test(state) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|fetch failed|unable to connect|connection (?:closed|ended|terminated)|CONNECTION_/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";

  return "error";
};

/** The first cause that says more than "it failed". */
export const errorsFailureKind = (error: unknown): ErrorsFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordErrorsFailure = (
  series: ErrorsHealthSeries,
  key: string,
  error: unknown,
) => recordErrorsProblem(series, key, errorsFailureKind(error));

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

/** Run one call to a dependency and record it: a thrown error by its kind,
 *  anything else as a success. */
export const recordErrorsCall = async <Result>(
  series: ErrorsHealthSeries,
  key: string,
  call: () => Promise<Result> | Result,
): Promise<Result> => {
  try {
    const result = await call();
    recordErrorsSuccess(series, key);
    return result;
  } catch (error) {
    recordErrorsFailure(series, key, error);
    throw error;
  }
};

/**
 * Record every method call on a store in a series, keyed by the method, for a
 * store adapter whose reads the package itself doesn't call. Methods run on
 * the store itself; wrapping twice records once.
 */
export const watchErrorsCalls = <Target extends object>(
  series: ErrorsHealthSeries,
  target: Target,
  options: { prefix?: string } = {},
): Target => {
  const prefix = options.prefix ?? "";
  const marker = Symbol.for(`@absolutejs/errors/watched/${series}/${prefix}`);
  if (Reflect.get(target, marker) === true) return target;
  const stand: Target = Object.create(target);
  return new Proxy(stand, {
    get: (_stand, property) => {
      if (property === marker) return true;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || typeof property !== "string")
        return value;
      const key = `${prefix}${property}`;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, target, args);
        } catch (error) {
          recordErrorsFailure(series, key, error);
          throw error;
        }
        if (!isThenable(result)) {
          recordErrorsSuccess(series, key);
          return result;
        }
        return Promise.resolve(result).then(
          (resolved) => {
            recordErrorsSuccess(series, key);
            return resolved;
          },
          (error: unknown) => {
            recordErrorsFailure(series, key, error);
            throw error;
          },
        );
      };
    },
  });
};

/** Note that something started; call the result when it is over. */
export const startErrorsWait = (series: ErrorsHealthSeries) => {
  const wait = Symbol(series);
  log.waiting.set(wait, { series, startedAt: Date.now() });

  return () => void log.waiting.delete(wait);
};

const countsSince = (name: string, since: number, until = Infinity) => {
  const total: ErrorsHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(name) ?? []) {
    if (minute + MINUTE <= since || minute >= until) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};
export const errorsCounts = (
  series: ErrorsHealthSeries,
  key: string,
  since: number,
) => countsSince(`${series}:${key}`, since);
export const keptErrorsSince = (since: number) => countsSince(KEPT, since);
export const seenErrors = (
  origin: ErrorsOrigin,
  since: number,
  until?: number,
) => countsSince(`seen:${origin}`, since, until).ok;

export const errorsWaitingSince = (series: ErrorsHealthSeries) =>
  [...log.waiting.values()]
    .filter((wait) => wait.series === series)
    .map((wait) => wait.startedAt);

export const errorsHealthEvents = (series: ErrorsHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearErrorsHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
  log.waiting.clear();
};
