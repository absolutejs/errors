/**
 * Shared fingerprinting + issue-derivation helpers. Lives in its own module so
 * the tracker (`index.ts`) and the ingest path (`ingest.ts`) compute IDENTICAL
 * fingerprints — events grouped client-side-captured vs. ingested must collapse
 * into the same issue. Zero runtime deps (Web Crypto only).
 */

/** Degenerate fingerprint used when hashing is impossible — 16 hex zeros. */
export const FALLBACK_FINGERPRINT = "0".repeat(16);

const stripDigits = (s: string): string => s.replace(/\d+/g, "0");
const stripQuoted = (s: string): string =>
  s.replace(/'[^']*'/g, "'?'").replace(/"[^"]*"/g, '"?"');

const isStackFrame = (line: string): boolean =>
  line.startsWith("at ") ||
  /^(?:[^@]*@)?(?:https?|file|blob|webpack):\/\/.+(?::\d+){1,2}$/u.test(line);

/** First "user" stack frame — supports V8 and WebKit/Firefox formats. */
const firstStackFrame = (stack: string | undefined): string => {
  if (stack === undefined) return "";
  for (const line of stack.split("\n")) {
    const trimmed = line.trim();
    if (isStackFrame(trimmed)) return trimmed;
  }
  return "";
};

// A compiled client graph ID is deployment metadata, not the identity of a
// failure. Keep the browser asset path and raw event evidence unchanged.
const normalizeClientAssetPath = (path: string): string =>
  path.replace(/\/_absolute\/assets\/[a-f0-9]{64}(?=\/)/gu, "");

// mktemp deployment roots are not part of a call site's identity. Keep the
// file path beneath the root and leave the original stack/culprit untouched.
const normalizeStackFrame = (frame: string): string =>
  stripDigits(
    normalizeClientAssetPath(frame).replace(
      /(^|[\s(@]|file:\/\/)\/tmp\/tmp\.[A-Za-z0-9_-]+(?=\/)/gu,
      "$1/tmp/tmp.<build>",
    ),
  );

// A generated asset hash identifies a build, not a distinct failure. Scope this
// to browser resource failures; ordinary messages and named files remain distinct.
const resourceMessage = (name: string, message: string): string => {
  if (name !== "ResourceLoadError" && name !== "ResourceLoadWarning")
    return message;
  return message.replace(/https?:\/\/[^\s]+/gu, (value) => {
    try {
      const url = new URL(value);
      const path = normalizeClientAssetPath(url.pathname).replace(
        /(^|\/)chunk-[A-Za-z0-9_-]{8,}\.(m?js|css)$/u,
        "$1chunk-<hash>.$2",
      );
      return `${url.origin}${path}`;
    } catch {
      return value;
    }
  });
};

// Only native member-access syntax is safe to retain. Never preserve quoted
// literals, computed keys, calls, URLs or arbitrary evaluated source.
const nativeMemberAccess = (
  name: string,
  message: string,
): string | undefined => {
  if (name !== "TypeError" || message.length > 240) return undefined;
  const match =
    /^(undefined|null) is not an object \(evaluating '([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*){1,8}(?: = undefined)?)'\)$/u.exec(
      message,
    );
  return match === null
    ? undefined
    : `${match[1]} is not an object (evaluating ${match[2]})`;
};

const normalizeMessage = (name: string, message: string): string => {
  const native = nativeMemberAccess(name, message);
  if (native !== undefined) return native;
  // Native member-call TypeErrors can rename the receiver with every minified
  // build. Preserve the property chain and source frame, which identify the
  // actual failed operation. Safari adds an equivalent explanatory suffix.
  const memberCall =
    name === "TypeError"
      ? /^([A-Za-z_$][\w$]*)(\??\.[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*) is not a function(?:\. \(In .* is undefined\))?$/u.exec(
          message,
        )
      : null;
  const stable =
    memberCall === null
      ? resourceMessage(name, message)
      : `<receiver>${memberCall[2]} is not a function`;
  return stripQuoted(stripDigits(normalizeClientAssetPath(stable))).slice(
    0,
    200,
  );
};
// Keep only known DOM/Vue member names; arbitrary quoted application keys stay private.
const NATIVE_DISPLAY_MEMBERS = new Set([
  "nextSibling",
  "parentNode",
  "__vnode",
]);
const nativePropertyDisplay = (
  name: string,
  message: string,
): string | undefined => {
  if (name !== "TypeError") return undefined;
  const match =
    /^Cannot (?:read properties of (?:null|undefined) \(reading|set properties of (?:null|undefined) \(setting) '([A-Za-z_$][\w$]{0,63})'\)$/u.exec(
      message,
    );
  return match?.[1] !== undefined && NATIVE_DISPLAY_MEMBERS.has(match[1])
    ? message
    : undefined;
};
const displayMessage = (message: string): string =>
  stripQuoted(message).slice(0, 200);

/**
 * Derive a human-readable issue title from a `(name, message)`. Quoted values
 * are removed for privacy, but meaningful digits such as HTTP status classes
 * remain visible. Fingerprint normalization is deliberately separate below.
 * Exported so store adapters can compute the issue row without reaching into
 * errors' internals.
 */
export const issueTitle = (name: string, message: string): string =>
  (message === ""
    ? name
    : `${name}: ${nativePropertyDisplay(name, message) ?? nativeMemberAccess(name, message) ?? displayMessage(resourceMessage(name, message))}`
  ).slice(0, 300);

/** Derive an issue culprit (top user stack frame) from a stack trace. */
export const issueCulprit = (stack: string | undefined): string =>
  firstStackFrame(stack);

/** The seed string a fingerprint hashes. A caller-supplied semantic grouping
 * key deliberately replaces the volatile error signature; project scoping is
 * still enforced by the issue store. */
export const fingerprintSeed = (input: {
  groupingKey?: string;
  name: string;
  message: string;
  stack?: string;
}): string => {
  if (input.groupingKey !== undefined) {
    return `grouping-key|${input.groupingKey.slice(0, 200)}`;
  }

  return [
    input.name,
    normalizeMessage(input.name, input.message ?? ""),
    normalizeStackFrame(firstStackFrame(input.stack)),
  ].join("|");
};

/**
 * The default fingerprint — 16-hex-char (64-bit) prefix of SHA-1 over the seed.
 * Used by both the tracker and the ingest endpoint so the two paths group
 * identically.
 */
export const computeFingerprint = async (input: {
  groupingKey?: string;
  name: string;
  message: string;
  stack?: string;
}): Promise<string> => {
  const hash = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(fingerprintSeed(input)),
  );
  const bytes = new Uint8Array(hash);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex.slice(0, 16);
};
