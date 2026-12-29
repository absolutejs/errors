/** Validate before creating timers, admitting events or starting eviction loops. */
export function boundedCount(
  key: string,
  value: number,
  minimum = 1,
  maximum = Number.MAX_SAFE_INTEGER,
) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new RangeError(
      key + " must be an integer between " + minimum + " and " + maximum,
    );
  return value;
}
