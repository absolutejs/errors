// Static only. Never invoke hooks, process payloads or echo source values.
const root = "@absolutejs/errors";
const target = (name, path = "", methods = []) => ({
  from: root + path,
  name,
  methods,
});
const targets = [
  target("createMemoryIssueStore", "", [
    "record",
    "recordCoalesced",
    "listIssues",
    "getIssue",
    "setState",
    "assign",
    "listEvents",
  ]),
  target("createErrorTracker", "", [
    "capture",
    "captureException",
    "metrics",
    "recentErrors",
    "clearRecent",
  ]),
  target("createInMemoryEventBuffer", "/ingest", ["push", "drain", "stats"]),
  target("createRecentIdSet", "/ingest", ["seen"]),
  target("createIngestEndpoint", "/ingest", ["ingest"]),
  target("createDrainer", "/ingest", ["flush", "stop"]),
  target("errorsPlugin", "/elysia"),
  target("createErrorsHealthChecks", "/health"),
  target("browserReportsEnvelope", "/reporting"),
  ...[
    "cachedSourceMapResolver",
    "symbolicate",
    "symbolicateStack",
    "parseStack",
  ].map((n) => target(n, "/symbolicate")),
];
function inspectErrors(r, { absent, unknown }) {
  const {
    get,
    errors,
    warnings,
    pending,
    call,
    prod,
    optionalText,
    callback,
    limit,
  } = r;
  const levels = ["error", "fatal", "info", "warning"],
    states = ["resolved", "ignored", "unresolved"];
  function check(v, label, valid, optional = false) {
    if (v === unknown) pending.add(label);
    else if (!(optional && v === absent) && !valid(v))
      errors.add("Check " + label);
  }
  const string = (v) => typeof v === "string" && v.trim().length > 0;
  const arg = (index, label, valid = string, optional = false) =>
    check(call.argumentLiteral(index), label, valid, optional);
  function hook(index, key) {
    const v = call.argumentCallback(index);
    check(v, key, (b) => b === true);
  }
  function event(prefix = "") {
    for (const key of ["project", "fingerprint", "name"]) r.text(prefix + key);
    check(
      get(prefix + "message"),
      prefix + "message",
      (v) => typeof v === "string",
    );
    check(get(prefix + "level"), prefix + "level", (v) => levels.includes(v));
    check(get(prefix + "at"), prefix + "at", Number.isFinite);
  }
  function noArgs() {
    if (call.argumentLiteral(0) !== absent)
      warnings.add("This operation takes no arguments");
  }
  function store(key) {
    if (
      call.factory?.(key)?.name === "createMemoryIssueStore" &&
      call.factory(key).from === root
    )
      return;
    r.methods(key, "record");
  }
  function buffer(key) {
    if (
      call.factory?.(key)?.name === "createInMemoryEventBuffer" &&
      call.factory(key).from === root + "/ingest"
    )
      return;
    r.methods(key, "push", "drain", "stats");
  }
  function bounds(prefix) {
    limit(prefix + "maxGroups");
    limit(prefix + "maxSamplesPerGroup");
  }
  function timer(prefix) {
    limit(prefix + "intervalMs");
    r.range(prefix + "intervalMs", 2147483647);
  }
  function ingest(prefix) {
    for (const key of ["maxEvents", "maxBytes"]) limit(prefix + key, 0);
    callback(prefix + "authorize", true);
    if (prod && get(prefix + "authorize") === absent)
      warnings.add(
        "Require authorization or verify a trusted upstream boundary",
      );
  }
  function hooks(prefix) {
    for (const key of ["prepare", "onError", "onIssue"])
      callback(prefix + key, true);
  }
  if (call.method) {
    switch (call.method) {
      case "record":
      case "push":
        event();
        break;
      case "recordCoalesced": {
        if (r.object("representative")) event("representative.");
        r.required("occurrences");
        limit("occurrences");
        for (const k of ["firstSeen", "lastSeen"])
          check(get(k), k, Number.isFinite);
        if (
          typeof get("firstSeen") === "number" &&
          typeof get("lastSeen") === "number" &&
          get("firstSeen") > get("lastSeen")
        )
          errors.add("Keep firstSeen at or before lastSeen");
        if (!call.isArray("samples"))
          check(get("samples"), "samples", () => false);
        const samples = call.members("samples", "list");
        if (
          samples &&
          typeof get("occurrences") === "number" &&
          samples.length > get("occurrences")
        )
          errors.add("Do not supply more samples than occurrences");
        break;
      }
      case "listIssues":
        limit("limit", 0);
        optionalText("project");
        optionalText("environment");
        check(get("state"), "state", (v) => states.includes(v), true);
        break;
      case "getIssue":
      case "listEvents":
      case "assign":
      case "setState":
        arg(0, "project");
        arg(1, "fingerprint");
        if (call.method === "setState")
          arg(2, "state", (v) => states.includes(v));
        if (call.method === "assign")
          arg(2, "assignee", (v) => v === null || string(v));
        if (call.method === "listEvents")
          arg(2, "limit", (v) => Number.isSafeInteger(v) && v >= 0, true);
        break;
      case "capture":
      case "captureException":
        if (call.argumentLiteral(0) === absent)
          errors.add("Provide the captured error");
        check(
          call.argumentLiteral(1, "level"),
          "level",
          (v) => levels.includes(v),
          true,
        );
        break;
      case "seen":
        arg(0, "event key");
        break;
      case "ingest":
        r.required("body");
        limit("bytes", 0);
        optionalText("key");
        if (call.objectLiteral("body")) {
          r.text("body.project");
          check(get("body.v"), "body.v", (v) => v === 1);
          if (!call.isArray("body.events"))
            check(get("body.events"), "body.events", () => false);
        }
        break;
      default:
        noArgs();
    }
    return;
  }
  switch (call.name) {
    case "createMemoryIssueStore":
      limit("maxIssues");
      limit("maxEventsPerIssue");
      if (prod) warnings.add("Memory issues are local and lost on restart");
      break;
    case "createErrorTracker":
      limit("maxRecent");
      limit("maxFingerprints");
      for (const key of ["release", "environment", "project"])
        optionalText(key);
      for (const key of ["clock", "onIssue", "fingerprint"])
        callback(key, true);
      if (get("audit") !== absent) r.methods("audit", "append");
      if (get("tracer") !== absent && r.object("tracer"))
        callback("tracer.startSpan", true);
      if (get("store") !== absent) store("store");
      else if (get("onIssue") !== absent)
        warnings.add("Configure a store for onIssue transitions");
      break;
    case "createInMemoryEventBuffer":
      bounds("");
      break;
    case "createRecentIdSet":
      limit("windowMs");
      limit("maxIds");
      callback("clock", true);
      break;
    case "createIngestEndpoint":
      buffer("buffer");
      ingest("");
      callback("clock", true);
      if (
        get("dedupe") !== absent &&
        get("dedupe") !== false &&
        !(
          call.factory?.("dedupe")?.name === "createRecentIdSet" &&
          call.factory("dedupe").from === root + "/ingest"
        )
      )
        r.methods("dedupe", "seen");
      if (get("redact") === false)
        warnings.add("Replace disabled redaction at a trusted boundary");
      else if (get("redact") !== true) callback("redact", true);
      break;
    case "createDrainer":
      timer("");
      limit("maxSamplesPerGroup");
      hooks("");
      store("store");
      buffer("buffer");
      if (
        call.objectLiteral("store") &&
        get("store.recordCoalesced") === absent
      )
        warnings.add(
          "A record-only store counts samples instead of all occurrences",
        );
      if (
        get("store.recordCoalesced") !== absent &&
        call.objectLiteral("store")
      )
        callback("store.recordCoalesced", true);
      break;
    case "errorsPlugin": {
      const tracker = get("tracker") !== absent;
      if (get("server") !== false) {
        if (get("server") !== absent) r.object("server");
        if (!tracker || get("server.capture") !== absent)
          callback("server.capture");
        else if (
          !(
            call.factory?.("tracker")?.name === "createErrorTracker" &&
            call.factory("tracker").from === root
          )
        )
          r.methods("tracker", "captureException");
        for (const k of ["context", "onCaptureError", "traceId"])
          callback("server." + k, true);
        limit("server.minimumStatus");
        r.range("server.minimumStatus", 599, 100);
        if (get("server.traceHeader") !== null)
          optionalText("server.traceHeader");
        if (typeof get("server.captureReturned5xx") !== "boolean")
          callback("server.captureReturned5xx", true);
      }
      if (get("ingest") !== absent && get("ingest") !== false) {
        if (!r.object("ingest")) break;
        if (get("ingest.store") !== absent) store("ingest.store");
        else if (!tracker)
          errors.add("Provide ingest.store or a tracker with a store");
        else if (call.objectLiteral("tracker")) store("tracker.store");
        else pending.add("tracker.store");
        if (get("ingest.buffer") !== absent) buffer("ingest.buffer");
        ingest("ingest.");
        hooks("ingest.");
        timer("ingest.");
        bounds("ingest.");
        optionalText("ingest.path");
        if (
          get("ingest.reporting") !== false &&
          get("ingest.reporting") !== absent &&
          r.object("ingest.reporting")
        ) {
          if (prod && get("ingest.reporting.authorize") === absent)
            warnings.add(
              "Reporting needs its own authorization or trusted boundary",
            );
          r.text("ingest.reporting.project");
          optionalText("ingest.reporting.path");
          callback("ingest.reporting.authorize", true);
          if (
            (get("ingest.path") === absent ? "/ingest" : get("ingest.path")) ===
              (get("ingest.reporting.path") === absent
                ? "/ingest/reports"
                : get("ingest.reporting.path")) &&
            get("ingest.path") !== unknown
          )
            errors.add("Use distinct ingest and reporting paths");
        }
      } else if (get("server") === false)
        warnings.add("Enable server capture or browser ingest");
      break;
    }
    case "createErrorsHealthChecks":
      optionalText("group");
      callback("now", true);
      limit("windowMs");
      limit("failAfter");
      limit("stuckAfterMs");
      limit("graceMs", 0);
      for (const k of ["warnShare", "warnRefusedShare", "warnFailedSendsShare"])
        check(get(k), k, (v) => Number.isFinite(v) && v >= 0 && v <= 1, true);
      check(
        get("warnRateTimes"),
        "warnRateTimes",
        (v) => Number.isFinite(v) && v > 0,
        true,
      );
      break;
    case "browserReportsEnvelope":
      if (call.argumentLiteral(0) === absent)
        errors.add("Provide browser reports");
      check(call.argumentLiteral(1, "project"), "project", string);
      check(
        call.argumentLiteral(1, "includeUserAgent"),
        "includeUserAgent",
        (v) => typeof v === "boolean",
        true,
      );
      arg(2, "receivedAt", Number.isFinite, true);
      break;
    case "cachedSourceMapResolver":
      hook(0, "resolve");
      r.secondary("max", 1);
      break;
    case "parseStack":
    case "symbolicateStack":
    case "symbolicate":
      arg(0, "stack", (v) => typeof v === "string");
      if (call.name !== "parseStack") hook(1, "resolve");
      break;
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "errors diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectErrors);
  },
};
