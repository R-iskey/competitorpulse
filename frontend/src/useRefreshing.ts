import { useCallback, useEffect, useRef, useState } from "react";

const REFRESH_EVERY_MS = 5000;

export interface Refreshing<T> {
  data: T | null;
  error: string | null;
  refresh: () => Promise<void>;
}

/** Loads data at once and then every 5 seconds while the page is visible. `load` must be stable. */
export function useRefreshing<T>(load: () => Promise<T>): Refreshing<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latestRequest = useRef(0);

  const refresh = useCallback(async () => {
    const request = (latestRequest.current += 1);
    const [nextData, nextError] = await load().then(
      (value) => [value, null] as const,
      (reason: unknown) => [null, reason instanceof Error ? reason.message : String(reason)] as const,
    );
    // An older answer must not replace a newer one.
    if (request !== latestRequest.current) return;
    if (nextError === null) setData(nextData);
    setError(nextError);
  }, [load]);

  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    void refresh();
    const timer = setInterval(refreshIfVisible, REFRESH_EVERY_MS);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      latestRequest.current += 1;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [refresh]);

  return { data, error, refresh };
}
