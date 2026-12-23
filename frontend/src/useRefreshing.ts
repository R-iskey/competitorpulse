import { useCallback, useEffect, useRef, useState } from "react";

const REFRESH_EVERY_MS = 5000;

export interface Refreshing<T> {
  data: T | null;
  error: string | null;
  refresh: () => Promise<void>;
}

/** Loads data at once and then again 5 seconds after each answer while the page is visible. `load` must be stable. */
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
    let isActive = true;
    let timer: number | undefined;
    // The next load starts only after the previous one ended, so slow answers still arrive.
    const loop = async () => {
      if (document.visibilityState === "visible") await refresh();
      if (isActive) timer = window.setTimeout(() => void loop(), REFRESH_EVERY_MS);
    };
    const refreshWhenBack = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    void loop();
    document.addEventListener("visibilitychange", refreshWhenBack);
    return () => {
      isActive = false;
      latestRequest.current += 1;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshWhenBack);
    };
  }, [refresh]);

  return { data, error, refresh };
}
