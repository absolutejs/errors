/** Convert native Reporting API deliveries using Beacon's shared issue identity. */
import {
  browserReportEvent,
  type BrowserReportContext,
} from "@absolutejs/beacon/reporting";
import type { BeaconEnvelope, BeaconEvent } from "./ingest";

export type BrowserReportingOptions = Pick<
  BrowserReportContext,
  "includeUserAgent" | "userAgent"
> & {
  project: string;
  release?: string;
  environment?: string;
};

/** Returns null for malformed deliveries and an envelope for valid batches. */
export const browserReportsEnvelope = (
  value: unknown,
  options: BrowserReportingOptions,
  receivedAt = Date.now(),
): BeaconEnvelope | null => {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  const events = parsed
    .slice(0, 100)
    .map((report) =>
      report !== null && typeof report === "object"
        ? browserReportEvent(report, {
            receivedAt,
            includeUserAgent: options.includeUserAgent,
            userAgent: options.userAgent,
          })
        : null,
    )
    .filter((event): event is BeaconEvent => event !== null);

  return {
    events,
    project: options.project,
    v: 1,
    ...(options.release === undefined ? {} : { release: options.release }),
    ...(options.environment === undefined
      ? {}
      : { environment: options.environment }),
  };
};
