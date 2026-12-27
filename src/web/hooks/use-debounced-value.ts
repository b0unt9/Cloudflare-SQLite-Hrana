import { useEffect, useState } from "react";

/**
 * Returns the value once it has not changed for a moment, such as when the user stops typing.
 *
 * @param value - Value that changes often.
 * @param delayMs - Time without a change in milliseconds.
 * @returns The latest value that stayed unchanged for this long, or the initial one.
 */
export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
