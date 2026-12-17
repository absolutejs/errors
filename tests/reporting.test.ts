import { describe, expect, test } from "bun:test";
import { browserReportsEnvelope } from "../src/reporting";

describe("browserReportsEnvelope", () => {
  test("maps crash deliveries into stable error events", () => {
    const envelope = browserReportsEnvelope(
      [
        {
          age: 250,
          body: { crash_report_api: { releaseChannel: "dev" } },
          type: "crash",
          url: "https://app.test/portal/deals?token=secret",
          user_agent: "intentionally not retained",
        },
      ],
      { environment: "dev", project: "dealroom", release: "abc123" },
      10_000,
    );

    expect(envelope).toMatchObject({
      environment: "dev",
      project: "dealroom",
      release: "abc123",
      v: 1,
    });
    expect(envelope?.events[0]).toMatchObject({
      at: 9750,
      groupingKey: "browser-report:crash:/portal/deals",
      level: "error",
      message: "Browser process crashed — /portal/deals",
      name: "BrowserCrash",
      tags: {
        reportType: "crash",
        signal: "browser_crash",
        sourcePath: "/portal/deals",
      },
    });
    expect(JSON.stringify(envelope)).not.toContain("user_agent");
  });

  test("groups policy reports by their browser-provided identity", () => {
    const envelope = browserReportsEnvelope(
      [
        {
          body: { id: "DocumentWrite" },
          type: "deprecation",
          url: "https://app.test/admin",
        },
      ],
      { project: "dealroom" },
    );
    expect(envelope?.events[0]).toMatchObject({
      groupingKey: "browser-report:deprecation:DocumentWrite",
      level: "warning",
      name: "BrowserReport",
      tags: { signal: "browser_report" },
    });
  });

  test("rejects non-array deliveries and skips malformed entries", () => {
    expect(browserReportsEnvelope({}, { project: "dealroom" })).toBeNull();
    expect(
      browserReportsEnvelope([null, { type: 12 }], { project: "dealroom" })
        ?.events,
    ).toEqual([]);
  });
});

test("excludes extension-owned policy reports without hiding first-party paths or crashes", () => {
  const sources = [
    "chrome-extension://abc/hooks.js",
    "moz-extension://abc/hooks.js",
    "safari-web-extension://abc/hooks.js",
    "https://app.test/moz-extension/hooks.js",
    "/moz-extension/hooks.js",
    "https://app.test/main.js",
  ];
  const envelope = browserReportsEnvelope(
    sources.map((sourceFile) => ({
      type: "deprecation",
      url: "https://app.test/",
      body: { id: "DocumentWrite", sourceFile },
    })),
    { project: "app" },
  );
  expect(envelope?.events).toHaveLength(3);
  expect(envelope?.events.map((event) => event.extra?.reportBody)).toEqual(
    sources.slice(3).map((sourceFile) => ({ id: "DocumentWrite", sourceFile })),
  );
  expect(
    browserReportsEnvelope(
      [
        {
          type: "crash",
          url: "https://app.test/",
          body: { sourceFile: sources[0] },
        },
      ],
      { project: "app" },
    )?.events,
  ).toHaveLength(1);
});

test("preserves original browser attribution with a bounded request-header fallback", () => {
  const options = {
    project: "test",
    includeUserAgent: true,
    userAgent: "Delivery browser",
  };
  const report = {
    type: "deprecation",
    url: "https://app.test/",
    user_agent: "Original browser",
    body: { id: "PersistentQuotaType", lineNumber: 2262, columnNumber: 49 },
  };
  const event = browserReportsEnvelope([report], options, 1000)?.events[0];
  expect(event?.tags).toMatchObject({
    userAgent: "Original browser",
    userAgentSource: "report",
    reportSource: "unavailable",
    sourceLine: "2262",
    sourceColumn: "49",
    reportDelivery: "reporting-api",
  });
  expect(event?.extra?.sessionId).toBeUndefined();
  expect(
    browserReportsEnvelope([{ ...report, user_agent: undefined }], options)
      ?.events[0]?.tags,
  ).toMatchObject({
    userAgent: "Delivery browser",
    userAgentSource: "delivery",
  });
  expect(
    browserReportsEnvelope([report], { project: "test" })?.events[0]?.tags
      ?.userAgent,
  ).toBeUndefined();
});

test("native and observer conversions compute the same issue fingerprint", async () => {
  const { browserReportEvent } = await import("@absolutejs/beacon/reporting");
  const { computeFingerprint } = await import("../src/fingerprint");
  const report = {
    type: "deprecation",
    url: "https://app.test/",
    body: {
      id: "PersistentQuotaType",
      sourceFile: "https://vendor.test/script.js",
      lineNumber: 2262,
      columnNumber: 49,
    },
  };
  const native = browserReportsEnvelope([report], { project: "test" })
    ?.events[0];
  const observed = browserReportEvent(report, { delivery: "observer" });
  if (!native?.name || !native.message || !observed?.name || !observed.message)
    throw Error("Missing report conversion");
  expect(
    await computeFingerprint({
      name: native.name,
      message: native.message,
      groupingKey: native.groupingKey,
    }),
  ).toBe(
    await computeFingerprint({
      name: observed.name,
      message: observed.message,
      groupingKey: observed.groupingKey,
    }),
  );
  expect(native.tags?.reportSource).toBe("third-party");
  expect(native.extra?.reportBody).toEqual(observed.extra?.reportBody);
});

test("native CSP delivery strips signed URLs, samples and policy nonces", () => {
  const envelope = browserReportsEnvelope(
    [
      {
        type: "csp-violation",
        url: "https://app.test/?private",
        body: {
          effectiveDirective: "connect-src",
          blockedURL: "https://upload.test/private?signature=private",
          originalPolicy: "nonce-private",
          sample: "private",
        },
      },
    ],
    { project: "test" },
  );
  expect(envelope?.events[0]?.extra?.reportBody).toMatchObject({
    blockedURL: "https://upload.test",
    effectiveDirective: "connect-src",
  });
  expect(JSON.stringify(envelope)).not.toContain("private");
});
