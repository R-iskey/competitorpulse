import { useEffect, useSyncExternalStore } from "react";
import { loadStatus } from "./api";
import { CompetitorList } from "./CompetitorList";
import { HealthNotice } from "./HealthNotice";
import { ModelComparison } from "./ModelComparison";
import { parseRoute, type Route } from "./routes";
import { Simulator } from "./Simulator";
import { Timeline } from "./Timeline";
import { useRefreshing } from "./useRefreshing";

function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
  };
}

const TITLES: Record<Route["page"], string> = {
  competitors: "Competitors",
  competitor: "Competitor",
  models: "Compare models",
  simulator: "Simulator",
};

export function App() {
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash);
  const route = parseRoute(hash);
  const { data: status, refresh } = useRefreshing(loadStatus);
  const title = route.page === "competitor" ? route.id : TITLES[route.page];

  useEffect(() => {
    document.title = `${title} - CompetitorPulse`;
    window.scrollTo(0, 0);
  }, [title]);

  const links = [
    { href: "#/", label: "Competitors", isCurrent: route.page === "competitors" || route.page === "competitor" },
    { href: "#/models", label: "Compare models", isCurrent: route.page === "models" },
    ...(status?.devTools ? [{ href: "#/simulator", label: "Simulator", isCurrent: route.page === "simulator" }] : []),
  ];

  return (
    <>
      <header className="masthead">
        <div className="masthead-inner">
          <a className="wordmark" href="#/">
            Competitor<span>Pulse</span>
          </a>
          <nav aria-label="Main">
            {links.map(({ href, label, isCurrent }) => (
              <a key={href} href={href} aria-current={isCurrent ? "page" : undefined}>
                {label}
              </a>
            ))}
          </nav>
        </div>
      </header>
      <main>
        {status && <HealthNotice status={status} />}
        {route.page === "competitors" && <CompetitorList status={status} />}
        {route.page === "competitor" && <Timeline key={route.id} id={route.id} />}
        {route.page === "models" && <ModelComparison status={status} />}
        {route.page === "simulator" && <Simulator status={status} onDone={refresh} />}
      </main>
    </>
  );
}
