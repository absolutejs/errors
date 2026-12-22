/**
 * `@absolutejs/errors/health` — error tracking's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team: people using the app notice none of this.
 *
 *   const checker = createHealthChecker({ checks: createErrorsHealthChecks() });
 *
 * Nothing to wire, and quiet is never broken. An app that throws errors is not
 * a broken tracker: only `errors_rate` looks at how many there are.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  browserDroppedSince,
  browserSendsSince,
  errorsCounts,
  errorsHealthEvents,
  errorsWaitingSince,
  keptErrorsSince,
  seenErrors,
  type ErrorsFailureKind,
  type ErrorsHealthEvent,
  type ErrorsHealthSeries,
  type ErrorsOrigin,
} from "./healthLog";

export {
  clearErrorsHealthLog,
  ERRORS_FAILURE,
  errorsFailure,
  errorsFailureKind,
  recordErrorsCall,
  recordErrorsFailure,
  recordErrorsProblem,
  recordErrorsSuccess,
  watchErrorsCalls,
  type ErrorsFailureKind,
  type ErrorsHealthEvent,
  type ErrorsHealthSeries,
} from "./healthLog";

export type ErrorsHealthCheckName =
  | "errors_storage"
  | "errors_lost"
  | "errors_waiting"
  | "errors_browser_reports"
  | "errors_capture"
  | "errors_alerts"
  | "errors_source_maps"
  | "errors_sinks"
  | "errors_rate";

export type ErrorsHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  Refused credentials and missing tables fail at once. */
  failAfter?: number;
  /** Share of attempts failing that warns. Default 0.01. */
  warnShare?: number;
  /** Share of browser reports turned away that warns. Default 0.5. */
  warnRefusedShare?: number;
  /** Share of browser sends that failed before getting through (as browsers
   *  report it) that warns. Default 0.5. */
  warnFailedSendsShare?: number;
  /** How many times the usual number of errors warns. Default 10. */
  warnRateTimes?: number;
  /** Something unanswered for this long warns. Default 1 min. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly ErrorsHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<ErrorsHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/errors";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERCENT = 100;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
const DEFAULT_WARN_REFUSED = 0.5;
const DEFAULT_WARN_FAILED_SENDS = 0.5;
const DEFAULT_WARN_RATE = 10;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Fewer errors or reports say little about a share or a rate. */
const MANY_TO_JUDGE = 20;
/* What is usual takes this long to learn. */
const BASELINE_MS = 10 * MINUTE;

/* These stay until someone acts, so one is enough. */
const LASTING: ReadonlySet<ErrorsHealthEvent["kind"]> = new Set([
  "credentials",
  "not-set-up",
] as const);
const REASONS: Partial<Record<ErrorsFailureKind, string>> = {
  busy: ": it is turning requests away",
  conflict: ": writes keep colliding",
  full: ": it is out of space",
  invalid: ": it returns data the package can't use",
  readonly: ": it only accepts reads",
  credentials: ": the key or password is refused",
  down: ": it can't be reached",
  "not-set-up": ": its tables are missing or out of date",
  rejected: ": it refuses what is sent",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly ErrorsHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const percent = (share: number) => Math.round(share * PERCENT * 10) / 10;

const reason = (events: readonly ErrorsHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

const ORIGINS: readonly ErrorsOrigin[] = ["server", "browser"];
const PLACES: Record<ErrorsOrigin, string> = {
  browser: "browsers",
  server: "the server",
};

export const createErrorsHealthChecks = (options: ErrorsHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
  const warnRefused = options.warnRefusedShare ?? DEFAULT_WARN_REFUSED;
  const warnFailedSends =
    options.warnFailedSendsShare ?? DEFAULT_WARN_FAILED_SENDS;
  const warnRate = options.warnRateTimes ?? DEFAULT_WARN_RATE;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: ErrorsHealthCheckName,
    description: Omit<HealthDescription, "audience">,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    const audience = options.describe?.[name]?.audience ?? "team";
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: ErrorsHealthSeries,
    words: { failed: string; working: string },
    only?: readonly string[],
  ) => {
    const since = now() - windowMs;
    const events = errorsHealthEvents(series).filter(
      (event) => event.at >= since && (only?.includes(event.key) ?? true),
    );
    const steps = [...new Set(events.map((event) => event.key))].map((key) => {
      const own = events.filter((event) => event.key === key);
      const counts = errorsCounts(series, key, since);

      return {
        counts,
        failures: own.filter((event) => !event.ok),
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
    const stuck = errorsWaitingSince(series).filter(
      (startedAt) => now() - startedAt >= stuckAfterMs,
    ).length;
    const observed = {
      failures: steps.reduce((sum, step) => sum + step.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      stuck,
      successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
      windowMs,
    };
    const lasting = worst.find(({ row }) =>
      LASTING.has(row.at(-1)?.kind ?? "success"),
    );
    if (lasting)
      return verdict(
        "fail",
        `${words.failed}${reason(lasting.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${plural(longest.row.length, "time")} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (step: (typeof steps)[number]) =>
      `${words.failed} ${plural(step.counts.failed, "time")} in the last ${windowMs / MINUTE} min${reason(step.failures)}`;
    const broken = steps.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = steps.find(
      ({ failures, share }) => failures.length > 0 && share >= warnShare,
    );
    if (some) return verdict("warn", message(some), observed);
    if (stuck > 0)
      return verdict(
        "warn",
        `${words.failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );

    return verdict("pass", words.working, observed);
  };

  const minutes = `${windowMs / MINUTE} min`;

  add(
    "errors_storage",
    {
      impact: "partial_outage",
      summary:
        "Errors can't be saved, so new problems in the app don't show up anywhere.",
      title: "Saving errors",
    },
    () =>
      judge("storage", {
        failed: "Saving errors failed",
        working: "Errors are being saved",
      }),
  );

  add(
    "errors_lost",
    {
      impact: "degraded",
      summary: "Some errors were dropped for good and can't be looked up.",
      title: "Lost errors",
    },
    () => {
      const { failed, ok } = keptErrorsSince(now() - HOUR);
      // Browsers say what they threw away when they couldn't reach us. A
      // browser can say anything, so this warns and never fails.
      const droppedInBrowsers = browserDroppedSince(now() - HOUR);
      const observed = {
        droppedInBrowsers,
        kept: ok,
        lost: failed,
        lostPercent: percent(failed / Math.max(1, failed + ok)),
      };
      if (failed > 0)
        return verdict(
          failed + ok >= MANY_TO_JUDGE && failed >= ok ? "fail" : "warn",
          `${plural(failed, "error")} lost in the last hour`,
          observed,
        );
      if (droppedInBrowsers > 0)
        return verdict(
          "warn",
          `Browsers dropped ${plural(droppedInBrowsers, "event")} they couldn't send in the last hour`,
          observed,
        );

      return verdict("pass", "No errors were lost in the last hour", observed);
    },
  );

  add(
    "errors_waiting",
    {
      impact: "degraded",
      summary:
        "Errors from browsers arrive but nothing collects them, so they are never saved.",
      title: "Collecting browser errors",
    },
    () => {
      const oldest = Math.min(now(), ...errorsWaitingSince("waiting"));
      const waitedMs = now() - oldest;

      return waitedMs >= stuckAfterMs
        ? verdict(
            waitedMs >= windowMs ? "fail" : "warn",
            `Errors from browsers have waited ${plural(Math.floor(waitedMs / MINUTE), "minute")} to be collected`,
            { waitedMs },
          )
        : verdict("pass", "Errors from browsers are collected", { waitedMs });
    },
  );

  add(
    "errors_browser_reports",
    {
      impact: "degraded",
      summary:
        "Errors that happen in people's browsers aren't accepted, so they go unseen.",
      title: "Errors from browsers",
    },
    () => {
      const own = judge(
        "ingest",
        {
          failed: "Taking errors from browsers failed",
          working: "Errors from browsers are accepted",
        },
        ["events"],
      );
      if (own.status !== "pass") return own;
      // Anyone can send nonsense, so this says what to look at and never fails.
      const since = now() - windowMs;
      const refused = errorsCounts("ingest", "refused", since).failed;
      const accepted = errorsCounts("ingest", "events", since).ok;
      const share = refused / Math.max(1, refused + accepted);
      // Sends that never arrived leave no trace here; only the browsers that
      // got through later can say how many of theirs failed first.
      const sends = browserSendsSince(since);
      const failedShare = sends.failed / Math.max(1, sends.failed + sends.ok);
      const observed = {
        ...own.observed,
        accepted,
        failedSends: sends.failed,
        refused,
      };
      if (refused + accepted >= MANY_TO_JUDGE && share >= warnRefused)
        return verdict(
          "warn",
          `${percent(share)}% of reports from browsers were turned away in the last ${minutes}: check their key, project and format`,
          observed,
        );
      if (
        sends.failed + sends.ok >= MANY_TO_JUDGE &&
        failedShare >= warnFailedSends
      )
        return verdict(
          "warn",
          `Browsers say ${percent(failedShare)}% of their sends failed before getting through in the last ${minutes}: check what sits in front of the ingest endpoint`,
          observed,
        );

      return verdict(own.status, own.message ?? "", observed);
    },
  );

  add(
    "errors_capture",
    {
      impact: "degraded",
      summary:
        "Errors thrown while answering requests aren't picked up, so they go unseen.",
      title: "Catching request errors",
    },
    () =>
      judge("capture", {
        failed: "Catching an error from a request failed",
        working: "Errors from requests are picked up",
      }),
  );

  add(
    "errors_alerts",
    {
      impact: "degraded",
      summary:
        "The code that tells the team about a new problem breaks, so nobody hears about it.",
      title: "Alerts about new errors",
    },
    () =>
      judge("alerts", {
        failed: "Alerting about a new error failed",
        working: "The team hears about new errors",
      }),
  );

  add(
    "errors_source_maps",
    {
      impact: "degraded",
      summary:
        "Errors from browsers are saved, but point at minified code instead of the original lines.",
      title: "Source maps",
    },
    () =>
      judge("maps", {
        failed: "Reading a source map failed",
        working: "Source maps can be read",
      }),
  );

  add(
    "errors_sinks",
    {
      impact: "degraded",
      summary:
        "Errors are saved, but something else that should get them misses them, such as the audit log or traces.",
      title: "Passing errors on",
    },
    () =>
      judge("sinks", {
        failed: "Passing an error on failed",
        working: "Errors reach the audit log and traces",
      }),
  );

  add(
    "errors_rate",
    {
      impact: "degraded",
      summary: "The app suddenly throws far more errors than usual.",
      title: "Number of errors",
    },
    () => {
      const since = now() - windowMs;
      const from = Math.max(since - HOUR + windowMs, createdAt);
      const learned = since - from;
      const readings = ORIGINS.map((origin) => {
        const recent = seenErrors(origin, since);
        // Whole minutes are counted, so the two spans never share one.
        const before = seenErrors(
          origin,
          from,
          Math.floor(since / MINUTE) * MINUTE,
        );
        const usual = (before / Math.max(learned, 1)) * windowMs;

        return { origin, recent, times: recent / Math.max(usual, 1), usual };
      });
      const worst = readings.toSorted((a, b) => b.times - a.times)[0];
      const observed = Object.fromEntries(
        readings.map(({ origin, recent, usual }) => [
          origin,
          { recent, usual: Math.round(usual) },
        ]),
      );

      return worst &&
        learned >= BASELINE_MS &&
        worst.recent >= MANY_TO_JUDGE &&
        worst.times >= warnRate
        ? verdict(
            "warn",
            `${plural(worst.recent, "error")} from ${PLACES[worst.origin]} in the last ${minutes}, usually about ${Math.round(worst.usual)}`,
            observed,
          )
        : verdict("pass", "No unusual number of errors", observed);
    },
  );

  return checks;
};
