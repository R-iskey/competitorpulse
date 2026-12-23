import { useSyncExternalStore } from "react";
import { CompetitorList } from "./CompetitorList";
import { loadStatus } from "./api";
import { DevPanel } from "./DevPanel";
import { idFromHash } from "./format";
import { ModelComparison } from "./ModelComparison";
import { StatusLine } from "./StatusLine";
import { Timeline } from "./Timeline";
import { useRefreshing } from "./useRefreshing";

function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
  };
}

export function App() {
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash);
  const id = idFromHash(hash);
  const { data: status, refresh } = useRefreshing(loadStatus);
  return (
    <>
      <h1>CompetitorPulse</h1>
      {status && <StatusLine status={status} />}
      {status?.devTools && <DevPanel onDone={refresh} />}
      {hash === "#/models" ? (
        <ModelComparison />
      ) : id === null ? (
        <CompetitorList />
      ) : (
        <Timeline key={id} id={id} />
      )}
    </>
  );
}
