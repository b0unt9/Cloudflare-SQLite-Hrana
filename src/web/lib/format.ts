const UNITS = ["B", "KB", "MB", "GB", "TB"];

/**
 * Formats a size with binary units, such as `1.5 MB`.
 *
 * @param bytes - Size in bytes.
 * @returns The size with at most one decimal place, in units up to `TB`.
 */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

const dateTimeFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

/**
 * Formats a time in seconds since the Unix epoch in the browser's time zone.
 *
 * @param epochSeconds - Time in seconds, not milliseconds.
 * @returns The date and time in English, without seconds.
 */
export function formatDateTime(epochSeconds: number): string {
  return dateTimeFormat.format(epochSeconds * 1000);
}

/**
 * Converts a time to a `datetime-local` input value in the browser's time zone.
 *
 * @param epochSeconds - Time in seconds since the Unix epoch.
 * @returns A value such as `2026-01-31T09:30`, rounded down to the minute.
 */
export function toLocalInputValue(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
