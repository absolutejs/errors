import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { Effect, Option } from "effect";
import { Elysia } from "elysia";
import { mountServerErrorBoundary } from "../src/elysia-server";
import {
  clearErrorsHealthLog,
  createErrorsHealthChecks,
  type ErrorsHealthCheckName,
  type ErrorsHealthOptions,
} from "../src/health";
import {
  errorsFailureKind,
  recordErrorsProblem,
  recordErrorsSuccess,
  recordSeenErrors,
  startErrorsWait,
} from "../src/healthLog";
import {
  createErrorTracker,
  createMemoryIssueStore,
  IssueStoreQueryError,
  IssueStoreSerializationError,
  type IssueStore,
  type IssueStoreError,
  type StoredEvent,
} from "../src/index";
import {
  createDrainer,
  createInMemoryEventBuffer,
  createIngestEndpoint,
  Unauthorized,
} from "../src/ingest";
import { symbolicateStack } from "../src/symbolicate";

const MINUTE = 60_000;
const HOUR_AGO = 60 * MINUTE;
const run = async (
  name: ErrorsHealthCheckName,
  options: ErrorsHealthOptions = {},
) => {
  const check = createErrorsHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const status = async (
  name: ErrorsHealthCheckName,
  options?: ErrorsHealthOptions,
) => (await run(name, options)).status;
const later = (ms: number) => ({ now: () => Date.now() + ms });

const event = (fingerprint = "a"): StoredEvent => ({
  at: Date.now(),
  fingerprint,
  level: "error",
  message: `${fingerprint} broke`,
  name: "Error",
  project: "acme",
});
/** A store whose answer can change. */
const switchable = () => {
  const memory = createMemoryIssueStore();
  const state: { refuse?: (event: StoredEvent) => unknown; writes: number } = {
    writes: 0,
  };
  const guard = <A, E extends IssueStoreError>(
    stored: StoredEvent,
    write: Effect.Effect<A, E>,
  ): Effect.Effect<A, IssueStoreError> =>
    Effect.suspend((): Effect.Effect<A, IssueStoreError> => {
      state.writes += 1;
      const cause = state.refuse?.(stored);

      return cause === undefined
        ? write
        : Effect.fail(new IssueStoreQueryError({ cause, op: "record" }));
    });
  const store: IssueStore = {
    ...memory,
    record: (stored) => guard(stored, memory.record(stored)),
    ...(memory.recordCoalesced && {
      recordCoalesced: (group) =>
        guard(group.representative, memory.recordCoalesced!(group)),
    }),
  };

  return { state, store };
};
const down = () =>
  Object.assign(new Error("connect ECONNREFUSED 10.0.0.4"), {
    code: "ECONNREFUSED",
  });

let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(console, "error").mockImplementation(() => undefined);
});
afterAll(() => quiet.mockRestore());
beforeEach(clearErrorsHealthLog);

describe("errors health checks", () => {
  test("pass when nothing has happened", async () => {
    for (const check of createErrorsHealthChecks({ graceMs: 0 }))
      expect((await check.check()).status).toBe("pass");
  });

  test("describe themselves, for the team unless told otherwise", () => {
    const checks = createErrorsHealthChecks({
      describe: { errors_storage: { audience: "public", title: "Errors" } },
      exclude: ["errors_sinks"],
      group: "Monitoring",
    });
    const described = new Map(checks.map((c) => [c.name, c.describe]));
    expect(described.has("errors_sinks")).toBe(false);
    expect(described.get("errors_storage")).toMatchObject({
      audience: "public",
      group: "Monitoring",
      source: "@absolutejs/errors",
      title: "Errors",
    });
    expect(described.get("errors_lost")?.audience).toBe("team");
    expect(described.get("errors_lost")).not.toHaveProperty("group");
  });

  test("pass during the grace period, and forget old failures", async () => {
    for (let index = 0; index < 3; index += 1)
      recordErrorsProblem("storage", "captures", "down");
    const result = await run("errors_storage", { graceMs: MINUTE });
    expect(result.status).toBe("pass");
    expect(result.observed?.wouldBe).toBe("fail");
    expect(await status("errors_storage")).toBe("fail");
    expect(await status("errors_storage", later(10 * MINUTE))).toBe("pass");
  });

  test("an app full of errors is not a broken tracker", async () => {
    const tracker = createErrorTracker({
      project: "acme",
      store: createMemoryIssueStore(),
    });
    for (let index = 0; index < 30; index += 1)
      await Effect.runPromise(tracker.capture(new Error(`bad ${index}`)));
    for (const check of createErrorsHealthChecks({ graceMs: 0 }))
      expect((await check.check()).status).toBe("pass");
  });
});

describe("saving errors", () => {
  test("a store that is down fails after three, without its text", async () => {
    const { state, store } = switchable();
    state.refuse = down;
    const tracker = createErrorTracker({ project: "acme", store });
    await Effect.runPromise(tracker.capture(new Error("secret customer")));
    expect(await status("errors_storage")).toBe("warn");
    expect((await run("errors_storage")).message).toContain("can't be reached");
    for (let index = 0; index < 2; index += 1)
      await Effect.runPromise(tracker.capture(new Error("secret customer")));
    const result = await run("errors_storage");
    expect(result).toMatchObject({
      message: "Saving errors failed 3 times in a row: it can't be reached",
      status: "fail",
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|acme|10\.0/u);
    expect((await run("errors_lost")).observed).toMatchObject({ lost: 3 });

    state.refuse = undefined;
    await Effect.runPromise(tracker.capture(new Error("fine")));
    expect(await status("errors_storage")).toBe("warn");
  });

  test("missing tables and a refused password fail at once", async () => {
    for (const cause of [
      Object.assign(new Error('relation "issues" does not exist'), {
        errno: "42P01",
      }),
      Object.assign(new Error("password authentication failed"), {
        errno: "28P01",
      }),
    ]) {
      clearErrorsHealthLog();
      for (let index = 0; index < 50; index += 1)
        recordErrorsSuccess("storage", "captures");
      const { state, store } = switchable();
      state.refuse = () => cause;
      const tracker = createErrorTracker({ project: "acme", store });
      await Effect.runPromise(tracker.capture(new Error("x")));
      expect(await status("errors_storage")).toBe("fail");
    }
  });

  test("a store that throws instead of failing is caught and counted", async () => {
    const tracker = createErrorTracker({
      project: "acme",
      store: {
        ...createMemoryIssueStore(),
        record: () => {
          throw down();
        },
      },
    });
    const outcome = await Effect.runPromise(tracker.capture(new Error("x")));
    expect(outcome.delivered.store).toBe("failed");
    expect((await run("errors_storage")).observed).toMatchObject({
      failures: 1,
    });
  });

  test("a save that never answers warns", async () => {
    const over = startErrorsWait("storage");
    expect(await status("errors_storage")).toBe("pass");
    expect(await status("errors_storage", later(2 * MINUTE))).toBe("warn");
    over();
    expect(await status("errors_storage", later(2 * MINUTE))).toBe("pass");
  });
});

describe("browser errors", () => {
  test("wait out an outage instead of being dropped", async () => {
    const { state, store } = switchable();
    const buffer = createInMemoryEventBuffer();
    const drainer = createDrainer({ buffer, intervalMs: 60_000, store });
    state.refuse = down;
    for (const fingerprint of ["a", "b", "c", "d", "e"])
      buffer.push(event(fingerprint));
    for (let index = 0; index < 8; index += 1)
      expect(await Effect.runPromise(drainer.flush())).toMatchObject({
        failures: 5,
      });
    // Three refusals say the store is down; the rest aren't tried.
    expect(state.writes).toBe(8 * 3);
    expect(await status("errors_storage")).toBe("fail");
    expect(await status("errors_lost")).toBe("pass");

    state.refuse = undefined;
    buffer.push(event("a"));
    expect(await drainer.stop()).toEqual({
      failures: 0,
      groups: 5,
      occurrences: 6,
    });
    expect((await run("errors_lost")).observed).toMatchObject({
      kept: 6,
      lost: 0,
    });
  });

  test("one that can never be saved is dropped, and said to be lost", async () => {
    const { state, store } = switchable();
    const buffer = createInMemoryEventBuffer();
    const drainer = createDrainer({ buffer, intervalMs: 60_000, store });
    state.refuse = ({ message }) =>
      message.startsWith("bad") ? new Error("no") : undefined;
    buffer.push(event("bad"));
    for (const fingerprint of ["u", "v", "w", "x", "y", "z"]) {
      buffer.push(event(fingerprint));
      await Effect.runPromise(drainer.flush());
    }
    await drainer.stop();
    expect(await run("errors_lost")).toMatchObject({
      message: "1 error lost in the last hour",
      observed: { kept: 6, lost: 1 },
      status: "warn",
    });
  });

  test("one the store can't write down isn't tried again", async () => {
    const buffer = createInMemoryEventBuffer();
    let writes = 0;
    const refuse = () => {
      writes += 1;

      return Effect.fail(
        new IssueStoreSerializationError({ cause: "x", fingerprint: "a" }),
      );
    };
    const drainer = createDrainer({
      buffer,
      intervalMs: 60_000,
      store: {
        ...createMemoryIssueStore(),
        record: refuse,
        recordCoalesced: refuse,
      },
    });
    buffer.push(event());
    await Effect.runPromise(drainer.flush());
    await drainer.stop();
    expect(writes).toBe(1);
    expect((await run("errors_lost")).observed).toMatchObject({ lost: 1 });
  });

  test("a throwing onError or alert doesn't stop the others", async () => {
    const { state, store } = switchable();
    const buffer = createInMemoryEventBuffer();
    const drainer = createDrainer({
      buffer,
      intervalMs: 60_000,
      onError: () => {
        throw new Error("hook");
      },
      onIssue: () => {
        throw new Error("chat is down");
      },
      store,
    });
    state.refuse = ({ message }) =>
      message.startsWith("a ") ? new Error("no") : undefined;
    for (const fingerprint of ["a", "b", "c", "d"])
      buffer.push(event(fingerprint));
    expect(await Effect.runPromise(drainer.flush())).toMatchObject({
      failures: 1,
      groups: 4,
    });
    expect(await status("errors_alerts")).toBe("fail");
    state.refuse = undefined;
    await drainer.stop();
  });

  test("a full buffer loses errors", async () => {
    const buffer = createInMemoryEventBuffer({ maxGroups: 1 });
    buffer.push(event("a"));
    expect(await status("errors_lost")).toBe("pass");
    buffer.push(event("b"));
    expect(await status("errors_lost")).toBe("warn");
  });

  test("a buffer nobody collects warns, then fails", async () => {
    const buffer = createInMemoryEventBuffer();
    buffer.push(event());
    expect(await status("errors_waiting")).toBe("pass");
    expect(await run("errors_waiting", later(2 * MINUTE))).toMatchObject({
      message: "Errors from browsers have waited 2 minutes to be collected",
      status: "warn",
    });
    expect(await status("errors_waiting", later(6 * MINUTE))).toBe("fail");
    buffer.drain();
    expect(await status("errors_waiting", later(6 * MINUTE))).toBe("pass");
  });

  test("nonsense only warns once it is half of many reports", async () => {
    const endpoint = createIngestEndpoint({
      buffer: createInMemoryEventBuffer(),
    });
    const send = (body: unknown) =>
      Effect.runPromise(Effect.either(endpoint.ingest({ body })));
    const good = {
      events: [{ message: "x", name: "Error" }],
      project: "acme",
      v: 1,
    };
    for (let index = 0; index < 19; index += 1) await send("not json");
    expect(await status("errors_browser_reports")).toBe("pass");
    await send({ project: 1 });
    expect(await status("errors_browser_reports")).toBe("warn");
    for (let index = 0; index < 21; index += 1) await send(good);
    expect(await run("errors_browser_reports")).toMatchObject({
      observed: { accepted: 21, refused: 20 },
      status: "pass",
    });
  });

  test("what browsers couldn't send warns, and never fails", async () => {
    const endpoint = createIngestEndpoint({
      authorize: ({ key }) =>
        key === "k"
          ? Effect.void
          : Effect.fail(new Unauthorized({ reason: "bad-key" })),
      buffer: createInMemoryEventBuffer(),
    });
    const send = (body: unknown, key = "k") =>
      Effect.runPromise(Effect.either(endpoint.ingest({ body, key })));
    const arrived = (delivery?: unknown) => ({
      events: [{ message: "x", name: "Error" }],
      project: "acme",
      v: 1,
      ...(delivery === undefined ? {} : { delivery }),
    });
    // A stranger's word counts for nothing.
    await send(arrived({ dropped: 900, failedSends: 900 }), "wrong");
    expect(await status("errors_lost")).toBe("pass");
    expect(await status("errors_browser_reports")).toBe("pass");

    await send(arrived({ dropped: 40, failedSends: 3 }));
    expect(await run("errors_lost")).toMatchObject({
      message: "Browsers dropped 40 events they couldn't send in the last hour",
      observed: { droppedInBrowsers: 40, lost: 0 },
      status: "warn",
    });
    // 9 arrived after 3 failures: retries on a bad connection are normal.
    for (let index = 0; index < 8; index += 1) await send(arrived());
    expect(await status("errors_browser_reports")).toBe("pass");
    for (let index = 0; index < 9; index += 1)
      await send(arrived({ failedSends: 2 }));
    expect(await run("errors_browser_reports")).toMatchObject({
      observed: { failedSends: 21 },
      status: "warn",
    });
    expect((await run("errors_browser_reports")).message).toContain(
      "of their sends failed before getting through",
    );
  });

  test("a delivery note out of bounds is turned away", async () => {
    const endpoint = createIngestEndpoint({
      buffer: createInMemoryEventBuffer(),
    });
    const result = await Effect.runPromise(
      Effect.either(
        endpoint.ingest({
          body: {
            delivery: { dropped: -1 },
            events: [{ message: "x", name: "Error" }],
            project: "acme",
            v: 1,
          },
        }),
      ),
    );
    expect(result._tag).toBe("Left");
    expect(await status("errors_lost")).toBe("pass");
  });

  test("an endpoint that breaks by itself fails", async () => {
    const endpoint = createIngestEndpoint({
      buffer: createInMemoryEventBuffer(),
      redact: () => {
        throw new Error("bug");
      },
    });
    for (let index = 0; index < 3; index += 1)
      await Effect.runPromiseExit(
        endpoint.ingest({
          body: {
            events: [{ message: "x", name: "E" }],
            project: "acme",
            v: 1,
          },
        }),
      );
    expect(await status("errors_browser_reports")).toBe("fail");
  });
});

describe("the other parts", () => {
  test("each sink is judged by itself", async () => {
    const tracker = createErrorTracker({
      audit: {
        append: () => {
          throw new Error("audit is closed");
        },
      },
      project: "acme",
      store: createMemoryIssueStore(),
    });
    for (let index = 0; index < 3; index += 1) {
      recordErrorsSuccess("sinks", "tracer");
      await Effect.runPromise(tracker.capture(new Error("x")));
    }
    expect(await status("errors_sinks")).toBe("fail");
    expect(await status("errors_storage")).toBe("pass");
  });

  test("a request's error that can't be captured is counted", async () => {
    const seen: unknown[] = [];
    const app = mountServerErrorBoundary(new Elysia(), {
      capture: () => {
        throw new Error("broken tracker");
      },
      onCaptureError: (error) => void seen.push(error),
    }).get("/", () => {
      throw new Error("app bug");
    });
    for (let index = 0; index < 3; index += 1)
      await app.handle(new Request("http://localhost/"));
    expect(seen).toHaveLength(3);
    expect(await status("errors_capture")).toBe("fail");
  });

  test("a file without a map is normal; an unreadable map is not", async () => {
    const stack = "Error: x\n    at f (https://app.test/a.js:1:1)";
    await Effect.runPromise(
      symbolicateStack(stack, () => Effect.succeed(Option.none())),
    );
    expect((await run("errors_source_maps")).observed).toMatchObject({
      failures: 0,
    });
    for (let index = 0; index < 3; index += 1)
      await Effect.runPromise(
        symbolicateStack(stack, () => Effect.succeed(Option.some("{broken"))),
      );
    expect(await status("errors_source_maps")).toBe("fail");
  });

  test("far more errors than usual warns, once usual is known", async () => {
    const now = Date.now();
    for (let minute = 10; minute < 50; minute += 1)
      recordSeenErrors("server", 1, now - minute * MINUTE);
    recordSeenErrors("server", 120, now);
    // Just started: nothing is usual yet.
    expect(await status("errors_rate")).toBe("pass");
    let clock = now - HOUR_AGO;
    const check = createErrorsHealthChecks({
      graceMs: 0,
      now: () => clock,
    }).find(({ name }) => name === "errors_rate");
    clock = now;
    expect(await check?.check()).toMatchObject({
      message: "120 errors from the server in the last 5 min, usually about 4",
      status: "warn",
    });
  });

  test("a busy app's steady errors don't warn", async () => {
    const now = Date.now();
    for (let minute = 0; minute < 59; minute += 1)
      recordSeenErrors("browser", 100, now - minute * MINUTE);
    let clock = now - HOUR_AGO;
    const check = createErrorsHealthChecks({
      graceMs: 0,
      now: () => clock,
    }).find(({ name }) => name === "errors_rate");
    clock = now;
    expect((await check?.check())?.status).toBe("pass");
  });

  test("failures are told apart by their cause", () => {
    const kind = (cause: unknown) =>
      errorsFailureKind(new IssueStoreQueryError({ cause, op: "record" }));
    expect(kind(down())).toBe("down");
    expect(kind({ errno: "42P01" })).toBe("not-set-up");
    expect(kind({ errno: "28P01" })).toBe("credentials");
    expect(kind({ errno: "53300" })).toBe("busy");
    expect(kind({ errno: "57014" })).toBe("timeout");
    expect(kind({ status: 422 })).toBe("rejected");
    expect(kind("odd")).toBe("error");
  });
});
