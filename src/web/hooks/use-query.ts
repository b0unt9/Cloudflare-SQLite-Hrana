import { useCallback, useEffect, useState } from "react";
import { type ApiError, request } from "@/lib/graphql";

/** State of a query. Earlier data stays available while new data is being loaded. */
export interface QueryState<T> {
  readonly data: T | undefined;
  readonly error: ApiError | undefined;
  readonly isLoading: boolean;
  /** Runs the query again. */
  readonly reload: () => void;
}

/**
 * Runs a GraphQL query and repeats it whenever the variables change.
 *
 * @param query - GraphQL document.
 * @param variables - Variables, which are compared by value.
 * @returns The latest data and error, and a function to run the query again.
 */
export function useQuery<T>(query: string, variables: object = {}): QueryState<T> {
  const key = JSON.stringify(variables);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<Omit<QueryState<T>, "reload">>({
    data: undefined,
    error: undefined,
    isLoading: true,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new version repeats the query.
  useEffect(() => {
    let isCurrent = true;
    setState((previous) => ({ ...previous, isLoading: true }));
    request<T>(query, JSON.parse(key)).then(
      (data) => {
        if (isCurrent) setState({ data, error: undefined, isLoading: false });
      },
      (error: ApiError) => {
        if (isCurrent) setState((previous) => ({ ...previous, error, isLoading: false }));
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [query, key, version]);

  const reload = useCallback(() => setVersion((current) => current + 1), []);
  return { ...state, reload };
}
