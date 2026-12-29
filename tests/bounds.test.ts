import { test, expect } from "bun:test";
import { Effect, Option } from "effect";
import {
  createMemoryIssueStore,
  createErrorTracker,
  type StoredEvent,
} from "../src";
import {
  createRecentIdSet,
  createInMemoryEventBuffer,
  createDrainer,
  createIngestEndpoint,
} from "../src/ingest";
import { cachedSourceMapResolver } from "../src/symbolicate";
const event = (project: string, fingerprint: string, at = 1): StoredEvent => ({
  project,
  fingerprint,
  name: "Error",
  level: "error",
  message: "fixture",
  at,
});
test("an unexpired duplicate at capacity neither evicts nor refreshes the oldest ID", () => {
  let now = 0;
  const ids = createRecentIdSet({ maxIds: 2, windowMs: 10, clock: () => now });
  expect(ids.seen("a")).toBe(false);
  now++;
  expect(ids.seen("b")).toBe(false);
  expect(ids.seen("b")).toBe(true);
  expect(ids.seen("a")).toBe(true);
  now = 10;
  expect(ids.seen("a")).toBe(false);
  expect(ids.seen("b")).toBe(true);
});
test("a single remembered ID still deduplicates", () => {
  const ids = createRecentIdSet({ maxIds: 1 });
  expect(ids.seen("a")).toBe(false);
  expect(ids.seen("a")).toBe(true);
  expect(ids.seen("b")).toBe(false);
  expect(ids.seen("a")).toBe(false);
});
test("project and fingerprint pairs stay separate in the store", async () => {
  const store = createMemoryIssueStore();
  for (const e of [event("sample team", "one"), event("sample", "team one")])
    await Effect.runPromise(store.record(e));
  expect(await Effect.runPromise(store.listIssues!())).toHaveLength(2);
});
test("project and fingerprint pairs stay separate in the buffer", () => {
  const buffer = createInMemoryEventBuffer();
  buffer.push(event("sample\0team", "one"));
  buffer.push(event("sample", "team\0one"));
  expect(buffer.drain()).toHaveLength(2);
});
for (const cap of [-1, Number.NaN, Infinity, 1.5]) {
  test("reject invalid capacities at construction " + cap, () => {
    expect(() => createErrorTracker({ maxRecent: cap })).toThrow(RangeError);
    expect(() => createErrorTracker({ maxFingerprints: cap })).toThrow(
      RangeError,
    );
    expect(() => createMemoryIssueStore({ maxEventsPerIssue: cap })).toThrow(
      RangeError,
    );
    expect(() => createMemoryIssueStore({ maxIssues: cap })).toThrow(
      RangeError,
    );
    expect(() => createRecentIdSet({ maxIds: cap })).toThrow(RangeError);
    expect(() => createRecentIdSet({ windowMs: cap })).toThrow(RangeError);
    expect(() => createInMemoryEventBuffer({ maxGroups: cap })).toThrow(
      RangeError,
    );
    expect(() =>
      createInMemoryEventBuffer({ maxSamplesPerGroup: cap }),
    ).toThrow(RangeError);
    expect(() =>
      cachedSourceMapResolver(() => Effect.succeed(Option.none()), {
        max: cap,
      }),
    ).toThrow(RangeError);
  });
}
test("out-of-order samples retain the earliest occurrence", async () => {
  const store = createMemoryIssueStore();
  for (const at of [5, 2])
    await Effect.runPromise(store.record(event("one", "two", at)));
  expect((await Effect.runPromise(store.listIssues!()))[0]?.firstSeen).toBe(2);
});
test("event IDs remain distinct across projects containing colons", async () => {
  const endpoint = createIngestEndpoint({
    buffer: createInMemoryEventBuffer(),
  });
  for (const [project, id] of [
    ["team:web", "a"],
    ["team", "web:a"],
  ]) {
    const body = {
      project,
      v: 1,
      events: [{ id, message: "boom", name: "Error" }],
    };
    expect((await Effect.runPromise(endpoint.ingest({ body }))).accepted).toBe(
      1,
    );
  }
});
test("invalid drainer and ingest limits fail before scheduling", () => {
  const buffer = createInMemoryEventBuffer(),
    store = createMemoryIssueStore();
  expect(() => createDrainer({ buffer, store, intervalMs: -1 })).toThrow(
    RangeError,
  );
  expect(() =>
    createDrainer({ buffer, store, maxSamplesPerGroup: NaN }),
  ).toThrow(RangeError);
  expect(() => createIngestEndpoint({ buffer, maxEvents: NaN })).toThrow(
    RangeError,
  );
  expect(() => createIngestEndpoint({ buffer, maxBytes: Infinity })).toThrow(
    RangeError,
  );
});
