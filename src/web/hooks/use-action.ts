import { useCallback, useState } from "react";

/** State of an operation that the user starts. */
export interface ActionState {
  readonly isPending: boolean;
  readonly error: Error | undefined;
  /** Runs an operation and records its error. Resolves to whether it succeeded. */
  readonly run: (operation: () => Promise<void>) => Promise<boolean>;
  /** Discards the error. */
  readonly reset: () => void;
}

/**
 * Tracks the progress and error of operations such as mutations.
 *
 * @returns The state of the latest operation, and functions to run one or discard its error.
 */
export function useAction(): ActionState {
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<Error>();

  const run = useCallback(async (operation: () => Promise<void>) => {
    setIsPending(true);
    setError(undefined);
    try {
      await operation();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error(String(caught)));
      return false;
    } finally {
      setIsPending(false);
    }
  }, []);
  const reset = useCallback(() => setError(undefined), []);
  return { isPending, error, run, reset };
}
