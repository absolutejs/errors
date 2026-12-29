/**
 * @absolutejs/errors/ingest — the server-side ingest pipeline for browser
 * `beacon` payloads.
 *
 *   POST → validate (effect Schema, untrusted)        [createIngestEndpoint]
 *        → push into an in-process COALESCING buffer    [createInMemoryEventBuffer]
 *        → 202 immediately
 *   ⟳ drainer (every ~500ms): flush coalesced groups   [createDrainer]
 *        → optional prepare() (e.g. symbolication)
 *        → ONE recordCoalesced per fingerprint (collapses thundering herds)
 *        → onIssue() on new / regression
 *
 * The buffer coalesces by `(project, fingerprint)`: N identical errors in a
 * window become a single `times_seen += N` upsert + a capped sample of raw
 * events, so an incident's herd touches the hot issue row once. It's in-process
 * and bounded (`maxGroups` × `maxSamplesPerGroup`) — no Redis. A `RedisEventBuffer`
 * or durable-log buffer can implement `EventBuffer` later WITHOUT touching the
 * endpoint, for the enterprise triggers (zero-loss SLA, cross-instance quotas).
 *
 * Errors-as-values: every rejection is a typed `IngestRejection` (tagged), each
 * mapping to a specific HTTP status via the exhaustive `ingestRejectionStatus`.
 *
 * The endpoint, buffer, and drainer are framework-agnostic. Elysia mounting is
 * provided only by the combined `errorsPlugin` in `@absolutejs/errors/elysia`.
 */
import { boundedCount } from "./limits";
import { Cause, Data, Effect, Either, ParseResult, Schema } from "effect";
import { computeFingerprint } from "./fingerprint";
import {
  errorsFailureKind,
  recordErrorsFailure,
  recordErrorsProblem,
  recordErrorsSuccess,
  recordBrowserDelivery,
  recordKeptErrors,
  recordSeenErrors,
  startErrorsWait,
} from "./healthLog";
import { redactTelemetryString, redactTelemetryValue } from "./redaction";
import { IssueStoreQueryError } from "./index";
import type {
  CoalescedGroup,
  IssueLevel,
  IssueStore,
  IssueStoreError,
  IssueUpsertResult,
  StoredEvent,
} from "./index";

const SEVERITY_RANK: Record<IssueLevel, number> = {
  error: 2,
  fatal: 3,
  info: 0,
  warning: 1,
};
const DEFAULT_MAX_SAMPLES_PER_GROUP = 10;

// =============================================================================
// In-process coalescing buffer
// =============================================================================

type Accumulator = {
  representative: StoredEvent;
  level: IssueLevel;
  occurrences: number;
  firstSeen: number;
  lastSeen: number;
  samples: StoredEvent[];
};

export type BufferStats = {
  /** Distinct (project, fingerprint) groups currently pending. */
  groups: number;
  /** Events pending (not yet drained). */
  events: number;
  /** Lifetime count of events dropped because `maxGroups` was full. */
  droppedGroups: number;
};

/**
 * The pluggable buffer seam. v1 ships `createInMemoryEventBuffer`; a Redis- or
 * durable-log-backed implementation drops in here when an enterprise guarantee
 * (zero-loss, cross-instance quota) demands it.
 */
export type EventBuffer = {
  /** Add a validated event to the coalescer. Sub-ms, synchronous, never fails. */
  push: (event: StoredEvent) => void;
  /** Return all pending coalesced groups and clear the buffer. */
  drain: () => CoalescedGroup[];
  stats: () => BufferStats;
};

export type InMemoryEventBufferOptions = {
  /**
   * Max distinct `(project, fingerprint)` groups held between flushes. New
   * groups beyond this are dropped (counted in `droppedGroups`) — bounds memory
   * to `maxGroups × maxSamplesPerGroup` regardless of event volume. Occurrence
   * counts within an existing group are unbounded (just an integer). Default 10_000.
   */
  maxGroups?: number;
  /** Max sampled raw events persisted per group per flush. Default 10. */
  maxSamplesPerGroup?: number;
};

const groupKey = (event: StoredEvent): string =>
  JSON.stringify([event.project, event.fingerprint]);

export const createInMemoryEventBuffer = (
  options: InMemoryEventBufferOptions = {},
): EventBuffer => {
  const maxGroups = boundedCount("maxGroups", options.maxGroups ?? 10_000);
  const maxSamples = boundedCount(
    "maxSamplesPerGroup",
    options.maxSamplesPerGroup ?? DEFAULT_MAX_SAMPLES_PER_GROUP,
  );
  const groups = new Map<string, Accumulator>();
  let pendingEvents = 0;
  let droppedGroups = 0;
  let collected: (() => void) | undefined;

  const push = (event: StoredEvent): void => {
    const key = groupKey(event);
    const acc = groups.get(key);
    if (acc === undefined) {
      if (groups.size >= maxGroups) {
        droppedGroups += 1; // backpressure: bound memory, shed load
        recordKeptErrors(0, 1);
        return;
      }
      collected ??= startErrorsWait("waiting");
      groups.set(key, {
        firstSeen: event.at,
        lastSeen: event.at,
        level: event.level,
        occurrences: 1,
        representative: event,
        samples: [event],
      });
      pendingEvents += 1;
      return;
    }
    acc.occurrences += 1;
    acc.representative = event; // latest wins for title/release/stack
    if (SEVERITY_RANK[event.level] > SEVERITY_RANK[acc.level]) {
      acc.level = event.level; // escalate, never de-escalate
    }
    if (event.at < acc.firstSeen) acc.firstSeen = event.at;
    if (event.at > acc.lastSeen) acc.lastSeen = event.at;
    acc.samples.push(event);
    if (acc.samples.length > maxSamples) acc.samples.shift();
    pendingEvents += 1;
  };

  const drain = (): CoalescedGroup[] => {
    const out: CoalescedGroup[] = [];
    for (const acc of groups.values()) {
      out.push({
        firstSeen: acc.firstSeen,
        lastSeen: acc.lastSeen,
        occurrences: acc.occurrences,
        representative: { ...acc.representative, level: acc.level },
        samples: acc.samples,
      });
    }
    groups.clear();
    collected?.();
    collected = undefined;
    pendingEvents = 0;
    return out;
  };

  return {
    drain,
    push,
    stats: () => ({
      droppedGroups,
      events: pendingEvents,
      groups: groups.size,
    }),
  };
};

// =============================================================================
// Payload schema (the beacon → ingest envelope)
// =============================================================================

const BeaconEventSchema = Schema.Struct({
  /** The sender's id for the event, so a batch resent after a lost reply
   *  is counted once. */
  id: Schema.optional(Schema.String.pipe(Schema.maxLength(64))),
  groupingKey: Schema.optional(Schema.String),
  name: Schema.String,
  message: Schema.String,
  level: Schema.optional(Schema.Literal("fatal", "error", "warning", "info")),
  stack: Schema.optional(Schema.String),
  at: Schema.optional(Schema.Number),
  traceId: Schema.optional(Schema.String),
  spanId: Schema.optional(Schema.String),
  replayId: Schema.optional(Schema.String),
  tags: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.String }),
  ),
  extra: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
});

/* What a browser couldn't deliver. The page keeps a failed batch and sends it
 * again, but it holds only so much, and only it knows how often its sends
 * failed: requests that never arrive leave no trace here. Bounded, because a
 * browser can say anything. */
const DeliveryCount = Schema.Int.pipe(Schema.between(0, 1_000_000));
const BeaconDeliverySchema = Schema.Struct({
  /** Events the page threw away because it could not send them in time. */
  dropped: Schema.optional(DeliveryCount),
  /** Sends that failed before this one got through. */
  failedSends: Schema.optional(DeliveryCount),
});

const BeaconEnvelopeSchema = Schema.Struct({
  v: Schema.Literal(1),
  project: Schema.String,
  release: Schema.optional(Schema.String),
  environment: Schema.optional(Schema.String),
  events: Schema.Array(BeaconEventSchema),
  delivery: Schema.optional(BeaconDeliverySchema),
});

export type BeaconEvent = typeof BeaconEventSchema.Type;
export type BeaconEnvelope = typeof BeaconEnvelopeSchema.Type;
export type BeaconDelivery = typeof BeaconDeliverySchema.Type;

/**
 * Defense-in-depth redaction for an already schema-validated browser event.
 * The client performs the same pass, but the ingest boundary does not trust it.
 */
export const redactBeaconEvent = (event: BeaconEvent): BeaconEvent => ({
  ...event,
  ...(event.groupingKey !== undefined
    ? { groupingKey: redactTelemetryString(event.groupingKey).slice(0, 200) }
    : {}),
  message: redactTelemetryString(event.message),
  ...(event.stack !== undefined
    ? { stack: redactTelemetryString(event.stack) }
    : {}),
  ...(event.tags !== undefined
    ? {
        tags: Object.fromEntries(
          Object.entries(event.tags).map(([key, value]) => [
            key,
            redactTelemetryValue(value, key),
          ]),
        ) as Record<string, string>,
      }
    : {}),
  ...(event.extra !== undefined
    ? {
        extra: redactTelemetryValue(event.extra) as Record<string, unknown>,
      }
    : {}),
});

// =============================================================================
// Typed rejections — each maps to ONE HTTP status (exhaustive switch)
// =============================================================================

export class PayloadTooLarge extends Data.TaggedError("PayloadTooLarge")<{
  limitBytes: number;
  actualBytes: number;
}> {}
export class MalformedJson extends Data.TaggedError("MalformedJson")<{
  cause: unknown;
}> {}
export class SchemaInvalid extends Data.TaggedError("SchemaInvalid")<{
  message: string;
}> {}
export class UnknownProject extends Data.TaggedError("UnknownProject")<{
  project: string;
}> {}
export class Unauthorized extends Data.TaggedError("Unauthorized")<{
  reason: "missing-key" | "bad-key";
}> {}
export class RateLimited extends Data.TaggedError("RateLimited")<{
  retryAfterMs: number;
}> {}
export class TooManyEvents extends Data.TaggedError("TooManyEvents")<{
  limit: number;
  actual: number;
}> {}

export type IngestRejection =
  | PayloadTooLarge
  | MalformedJson
  | SchemaInvalid
  | UnknownProject
  | Unauthorized
  | RateLimited
  | TooManyEvents;

/** Map a rejection to its HTTP status. Exhaustive — adding a tag is a compile error. */
export const ingestRejectionStatus = (rejection: IngestRejection): number => {
  switch (rejection._tag) {
    case "PayloadTooLarge":
      return 413;
    case "MalformedJson":
    case "SchemaInvalid":
      return 400;
    case "TooManyEvents":
      return 422;
    case "Unauthorized":
      return 401;
    case "UnknownProject":
      return 404;
    case "RateLimited":
      return 429;
  }
};

// =============================================================================
// Ingest endpoint (framework-agnostic)
// =============================================================================

export type IngestAuthorizer = (input: {
  project: string;
  key?: string;
}) => Effect.Effect<void, Unauthorized | UnknownProject>;

export type IngestOptions = {
  buffer: EventBuffer;
  /** Per-request authorization. Omit to accept any project (dev / trusted edge). */
  authorize?: IngestAuthorizer;
  /** Reject envelopes whose byte size exceeds this. Default 512_000 (512 KB). */
  maxBytes?: number;
  /** Reject envelopes carrying more than this many events. Default 1000. */
  maxEvents?: number;
  /** Override `Date.now()` for `at` defaults / tests. */
  clock?: () => number;
  /**
   * Defense-in-depth redaction after validation and before fingerprinting or
   * buffering. Default true. Pass a function to replace the built-in policy.
   */
  redact?: boolean | ((event: BeaconEvent) => BeaconEvent);
  /**
   * Skips an event whose `id` was already accepted for the project, so a
   * beacon batch resent after a lost reply isn't counted twice. Default: ids
   * remembered in this process for 10 minutes (at most 100 000). Pass a
   * shared `seen` when several processes ingest, or `false` to count every
   * event. `seen` answers whether the key was seen and records it.
   */
  dedupe?: false | { seen: (key: string) => boolean | Promise<boolean> };
};

export type IngestAccepted = {
  project: string;
  accepted: number;
  /** Events skipped because their id was already accepted. */
  duplicates?: number;
};

const DEDUPE_WINDOW_MS = 10 * 60_000;
const DEDUPE_MAX_IDS = 100_000;

/** Ids seen in the last `windowMs`, at most `maxIds` (oldest forgotten
 *  first): the default ingest dedupe. */
export const createRecentIdSet = (
  options: { clock?: () => number; maxIds?: number; windowMs?: number } = {},
) => {
  const clock = options.clock ?? Date.now;
  const windowMs = boundedCount(
    "windowMs",
    options.windowMs ?? DEDUPE_WINDOW_MS,
  );
  const maxIds = boundedCount("maxIds", options.maxIds ?? DEDUPE_MAX_IDS);
  /* Insertion order is age order. */
  const seenAt = new Map<string, number>();
  return {
    seen: (key: string) => {
      const now = clock();
      for (const [oldest, at] of seenAt) {
        if (now - at < windowMs) break;
        seenAt.delete(oldest);
      }
      if (seenAt.has(key)) return true;
      if (seenAt.size >= maxIds) {
        const oldest = seenAt.keys().next().value;
        if (oldest !== undefined) seenAt.delete(oldest);
      }
      seenAt.set(key, now);
      return false;
    },
  };
};

export type IngestRequest = {
  /** Parsed object, or a raw JSON string (which will be parsed). */
  body: unknown;
  /** Byte size, when known (e.g. Content-Length) — enforces `maxBytes`. */
  bytes?: number;
  /** Auth key, when present (e.g. `x-beacon-key` header). */
  key?: string;
};

export type IngestEndpoint = {
  ingest: (
    request: IngestRequest,
  ) => Effect.Effect<IngestAccepted, IngestRejection>;
};

export const createIngestEndpoint = (
  options: IngestOptions,
): IngestEndpoint => {
  const maxBytes = boundedCount("maxBytes", options.maxBytes ?? 512_000, 0);
  const maxEvents = boundedCount("maxEvents", options.maxEvents ?? 1000, 0);
  const clock = options.clock ?? Date.now;
  const decode = Schema.decodeUnknown(BeaconEnvelopeSchema);
  const dedupe =
    options.dedupe === false
      ? undefined
      : (options.dedupe ?? createRecentIdSet({ clock }));
  const redact =
    typeof options.redact === "function"
      ? options.redact
      : options.redact === false
        ? (event: BeaconEvent) => event
        : redactBeaconEvent;

  const toStored = (
    event: BeaconEvent,
    envelope: BeaconEnvelope,
    fingerprint: string,
    now: number,
  ): StoredEvent => {
    const stored: StoredEvent = {
      at: event.at ?? now,
      fingerprint,
      level: event.level ?? "error",
      message: event.message,
      name: event.name,
      project: envelope.project,
    };
    if (event.groupingKey !== undefined) stored.groupingKey = event.groupingKey;
    if (event.stack !== undefined) stored.stack = event.stack;
    if (envelope.release !== undefined) stored.release = envelope.release;
    if (envelope.environment !== undefined) {
      stored.environment = envelope.environment;
    }
    if (event.traceId !== undefined) stored.traceId = event.traceId;
    if (event.spanId !== undefined) stored.spanId = event.spanId;
    if (event.replayId !== undefined) stored.replayId = event.replayId;
    if (event.tags !== undefined) stored.tags = { ...event.tags };
    if (event.extra !== undefined) stored.extra = { ...event.extra };
    return stored;
  };

  const ingest = (
    request: IngestRequest,
  ): Effect.Effect<IngestAccepted, IngestRejection> =>
    Effect.gen(function* () {
      if (request.bytes !== undefined && request.bytes > maxBytes) {
        return yield* Effect.fail(
          new PayloadTooLarge({
            actualBytes: request.bytes,
            limitBytes: maxBytes,
          }),
        );
      }

      const parsed =
        typeof request.body === "string"
          ? yield* Effect.try({
              catch: (cause) => new MalformedJson({ cause }),
              try: () => JSON.parse(request.body as string) as unknown,
            })
          : request.body;

      const envelope = yield* decode(parsed).pipe(
        Effect.mapError(
          (error) =>
            new SchemaInvalid({
              message: ParseResult.TreeFormatter.formatErrorSync(error),
            }),
        ),
      );

      if (envelope.events.length > maxEvents) {
        return yield* Effect.fail(
          new TooManyEvents({
            actual: envelope.events.length,
            limit: maxEvents,
          }),
        );
      }

      if (options.authorize !== undefined) {
        yield* options.authorize({
          project: envelope.project,
          ...(request.key !== undefined ? { key: request.key } : {}),
        });
      }

      const now = clock();
      let duplicates = 0;
      for (const rawEvent of envelope.events) {
        if (dedupe && rawEvent.id !== undefined) {
          // Escape only the project prefix so ordinary shared dedupe keys stay stable.
          const projectKey = envelope.project
            .replaceAll("%", "%25")
            .replaceAll(":", "%3A");
          const key = `${projectKey}:${rawEvent.id}`;
          if (yield* Effect.promise(async () => dedupe.seen(key))) {
            duplicates += 1;
            continue;
          }
        }
        const event = redact(rawEvent);
        const fingerprint = yield* Effect.promise(() =>
          computeFingerprint({
            ...(event.groupingKey !== undefined
              ? { groupingKey: event.groupingKey }
              : {}),
            message: event.message,
            name: event.name,
            ...(event.stack !== undefined ? { stack: event.stack } : {}),
          }),
        );
        options.buffer.push(toStored(event, envelope, fingerprint, now));
      }

      const accepted = envelope.events.length - duplicates;
      recordSeenErrors("browser", accepted);
      // Counted only once the sender is authorized, so strangers can't fill it.
      recordBrowserDelivery(
        envelope.delivery?.dropped ?? 0,
        envelope.delivery?.failedSends ?? 0,
      );

      return {
        accepted,
        project: envelope.project,
        ...(duplicates > 0 ? { duplicates } : {}),
      };
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => recordErrorsSuccess("ingest", "events")),
      ),
      // Apart from our own failures: anyone can send nonsense.
      Effect.tapError(() =>
        Effect.sync(() => recordErrorsProblem("ingest", "refused", "rejected")),
      ),
      Effect.tapDefect((cause) =>
        Effect.sync(() =>
          recordErrorsFailure("ingest", "events", Cause.squash(cause)),
        ),
      ),
    );

  return { ingest };
};

// =============================================================================
// Drainer — flushes coalesced groups to the store on an interval
// =============================================================================

export type FlushResult = {
  /** Distinct groups flushed this cycle. */
  groups: number;
  /** Total occurrences represented (sum of coalesced counts). */
  occurrences: number;
  /** Groups that failed to persist (store error). */
  failures: number;
};

export type DrainerOptions = {
  buffer: EventBuffer;
  store: IssueStore;
  /** Flush interval (ms). Default 500. */
  intervalMs?: number;
  /**
   * Applied to each sampled event before persistence — the symbolication hook.
   * Wire `@absolutejs/errors/symbolicate` here to rewrite minified stacks. Off
   * the hot path (runs in the drainer, not the request).
   */
  prepare?: (event: StoredEvent) => Effect.Effect<StoredEvent>;
  /** Max prepared samples retained when raw groups merge canonically. Default 10. */
  maxSamplesPerGroup?: number;
  /** Fired per NEW or REGRESSED issue — the alerting hook (→ @absolutejs/dispatch). */
  onIssue?: (result: IssueUpsertResult) => void | Promise<void>;
  /** Fired when a group fails to persist (store degraded). */
  onError?: (error: IssueStoreError) => void;
};

export type Drainer = {
  /** Flush all pending groups once, now. Also what the interval invokes. */
  flush: () => Effect.Effect<FlushResult>;
  /** Stop the interval and do a final flush (call on graceful shutdown). */
  stop: () => Promise<FlushResult>;
};

type Held = {
  /** Flushes it failed in while other groups got through. */
  failures: number;
  group: CoalescedGroup;
};
const MAX_HELD_GROUPS = 10_000;
const MAX_GROUP_FAILURES = 5;
const STORE_DOWN_AFTER = 3;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;

export const createDrainer = (options: DrainerOptions): Drainer => {
  const intervalMs = boundedCount(
    "intervalMs",
    options.intervalMs ?? 500,
    1,
    2147483647,
  );
  const maxSamples = boundedCount(
    "maxSamplesPerGroup",
    options.maxSamplesPerGroup ?? DEFAULT_MAX_SAMPLES_PER_GROUP,
  );
  const { buffer, store } = options;
  const recordCoalesced = store.recordCoalesced;

  const persist = (
    group: CoalescedGroup,
  ): Effect.Effect<IssueUpsertResult, IssueStoreError> => {
    if (recordCoalesced !== undefined) return recordCoalesced(group);
    // Degraded fallback (adapter has no coalesced path): record each sample
    // once. `times_seen` then reflects the sample count, not true occurrences.
    // Both bundled adapters implement recordCoalesced, so this is rare.
    return Effect.gen(function* () {
      // The representative usually duplicates the newest sample. Retain
      // transition flags from the first write even as later writes update the issue.
      const [first, ...rest] = group.samples;
      let result = yield* store.record(first ?? group.representative);
      for (const sample of rest) {
        const next = yield* store.record(sample);
        result = {
          ...next,
          isNew: result.isNew || next.isNew,
          isRegression: result.isRegression || next.isRegression,
        };
      }
      return result;
    });
  };

  const canonicalize = (group: CoalescedGroup): Effect.Effect<CoalescedGroup> =>
    Effect.gen(function* () {
      const representative =
        options.prepare !== undefined
          ? yield* options.prepare(group.representative)
          : group.representative;
      const samples =
        options.prepare !== undefined
          ? yield* Effect.all(group.samples.map(options.prepare))
          : group.samples;
      // `prepare` may source-map a release-specific minified frame or redact a
      // message. Recompute from that canonical representation so two builds of
      // the same source failure persist under one durable issue fingerprint.
      const fingerprint = yield* Effect.promise(() =>
        computeFingerprint({
          ...(representative.groupingKey !== undefined
            ? { groupingKey: representative.groupingKey }
            : {}),
          message: representative.message,
          name: representative.name,
          ...(representative.stack !== undefined
            ? { stack: representative.stack }
            : {}),
        }),
      );
      return {
        ...group,
        representative: { ...representative, fingerprint },
        samples: samples.map((sample) => ({ ...sample, fingerprint })),
      };
    });

  const mergeCanonicalGroups = (groups: CoalescedGroup[]): CoalescedGroup[] => {
    const merged = new Map<string, CoalescedGroup>();
    for (const group of groups) {
      const key = groupKey(group.representative);
      const current = merged.get(key);
      if (current === undefined) {
        merged.set(key, group);
        continue;
      }
      const latest =
        group.lastSeen >= current.lastSeen
          ? group.representative
          : current.representative;
      const level =
        SEVERITY_RANK[group.representative.level] >
        SEVERITY_RANK[current.representative.level]
          ? group.representative.level
          : current.representative.level;
      const samples = [...current.samples, ...group.samples]
        .sort((a, b) => a.at - b.at)
        .slice(-maxSamples);
      merged.set(key, {
        firstSeen: Math.min(current.firstSeen, group.firstSeen),
        lastSeen: Math.max(current.lastSeen, group.lastSeen),
        occurrences: current.occurrences + group.occurrences,
        representative: { ...latest, level },
        samples,
      });
    }
    return [...merged.values()];
  };

  /* Groups the store refused, kept for the next flush. */
  let held: Held[] = [];

  const hold = (group: CoalescedGroup, failures: number) => {
    if (held.length >= MAX_HELD_GROUPS || failures >= MAX_GROUP_FAILURES)
      recordKeptErrors(0, group.occurrences);
    else held.push({ failures, group });
  };

  const alert = (upsert: IssueUpsertResult) =>
    Effect.gen(function* () {
      // A throwing onIssue must not break the flush.
      const alerted = yield* Effect.either(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () => Promise.resolve(options.onIssue?.(upsert)),
        }),
      );
      if (Either.isRight(alerted)) recordErrorsSuccess("alerts", "onIssue");
      else recordErrorsFailure("alerts", "onIssue", alerted.left);
    });

  const reportFailure = (error: IssueStoreError) => {
    try {
      options.onError?.(error);
    } catch (hookError) {
      console.error("[errors] drainer onError threw:", hookError);
    }
  };

  /* A `prepare` that dies costs its group the source map, not its existence. */
  const prepared = (group: CoalescedGroup) =>
    canonicalize(group).pipe(
      Effect.catchAllDefect((cause) =>
        Effect.sync(() => {
          recordErrorsFailure("maps", "prepare", cause);

          return group;
        }),
      ),
    );

  const write = (group: CoalescedGroup) => {
    const done = startErrorsWait("storage");

    return Effect.either(
      Effect.suspend(() => persist(group)).pipe(
        Effect.catchAllDefect((cause) =>
          Effect.fail(new IssueStoreQueryError({ cause, op: "drain" })),
        ),
        Effect.ensuring(Effect.sync(done)),
      ),
    );
  };

  const flushOnce = (): Effect.Effect<FlushResult> =>
    Effect.gen(function* () {
      const waiting = held;
      held = [];
      const before = new Map(
        waiting.map(({ failures, group }) => [
          groupKey(group.representative),
          failures,
        ]),
      );
      const fresh = yield* Effect.all(buffer.drain().map(prepared));
      const groups = mergeCanonicalGroups([
        ...waiting.map(({ group }) => group),
        ...fresh,
      ]);
      const refused: CoalescedGroup[] = [];
      let occurrences = 0;
      let failures = 0;
      let failedInRow = 0;
      for (const group of groups) {
        // The store is down: waiting for every group to time out helps nobody.
        if (failedInRow >= STORE_DOWN_AFTER) {
          failures += 1;
          refused.push(group);
          continue;
        }
        const result = yield* write(group);
        if (Either.isRight(result)) {
          failedInRow = 0;
          occurrences += group.occurrences;
          recordErrorsSuccess("storage", "browser");
          recordKeptErrors(group.occurrences, 0);
          const upsert = result.right;
          if (
            (upsert.isNew || upsert.isRegression) &&
            options.onIssue !== undefined
          )
            yield* alert(upsert);
        } else {
          failures += 1;
          failedInRow += 1;
          recordErrorsFailure("storage", "browser", result.left);
          // It can't be written as it is, now or later.
          if (result.left._tag === "IssueStoreSerializationError")
            recordKeptErrors(0, group.occurrences);
          else refused.push(group);
          reportFailure(result.left);
        }
      }
      // Only a group that fails while others get through is to blame itself.
      const alone = failures < groups.length ? 1 : 0;
      for (const group of refused)
        hold(group, (before.get(groupKey(group.representative)) ?? 0) + alone);
      if (failures > 0 && alone === 0) {
        outage = Math.min(outage * 2 || FIRST_RETRY_MS, LAST_RETRY_MS);
        retryAt = Date.now() + outage;
      } else outage = 0;

      return { failures, groups: groups.length, occurrences };
    });

  let outage = 0;
  let retryAt = 0;
  /* One flush at a time, so a slow store isn't asked twice and a shutdown waits
   * for the one that is running. */
  let last: Promise<unknown> = Promise.resolve();
  let running = 0;
  const flush = (): Effect.Effect<FlushResult> =>
    Effect.promise(() => {
      running += 1;
      const next = last.then(() => Effect.runPromise(flushOnce()));
      last = next
        .catch(() => undefined)
        .then(() => {
          running -= 1;
        });

      return next;
    });

  const timer = setInterval(() => {
    if (running > 0 || Date.now() < (outage > 0 ? retryAt : 0)) return;
    if (held.length === 0 && buffer.stats().groups === 0) return;
    void Effect.runPromise(flush()).catch((error: unknown) => {
      recordErrorsFailure("storage", "browser", error);
      // The driver's error can carry a host or user: log only its kind.
      console.error(
        `[errors] flushing browser errors failed: ${errorsFailureKind(error)}`,
      );
    });
  }, intervalMs);
  // Don't keep the process alive solely for the drainer.
  (timer as { unref?: () => void }).unref?.();

  return {
    flush,
    stop: async () => {
      clearInterval(timer);
      return Effect.runPromise(flush());
    },
  };
};
