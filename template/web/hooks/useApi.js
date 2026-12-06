import { useCallback, useEffect, useState } from "react";

/**
 * Minimal stand-in for @gadgetinc/react's useFindMany/useFindFirst:
 * returns [{ data, fetching, error }, refetch].
 */
export function useApi(fn, deps = []) {
  const [state, setState] = useState({ data: undefined, fetching: true, error: null });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fn, deps);

  const refetch = useCallback(async () => {
    setState((s) => ({ ...s, fetching: true, error: null }));
    try {
      const data = await run();
      setState({ data, fetching: false, error: null });
      return data;
    } catch (error) {
      setState({ data: undefined, fetching: false, error });
    }
  }, [run]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  return [state, refetch];
}
