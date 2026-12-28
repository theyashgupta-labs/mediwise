import { useEffect } from "react";
import { getRouteApi, useLocation } from "@tanstack/react-router";
import { AskThreadContainer } from "./ask-thread-container";

declare module "@tanstack/react-router" {
  interface HistoryState {
    askDraft?: string;
  }
}

const route = getRouteApi("/_app/ask");

export function AskContainer() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const draft = useLocation({ select: (location) => location.state.askDraft });

  useEffect(() => {
    if ("q" in search || draft !== undefined) {
      void navigate({ search: { report: search.report }, state: {}, replace: true });
    }
  }, [draft, navigate, search]);

  return (
    <AskThreadContainer
      variant="page"
      reportId={search.report}
      prefill={search.q ?? draft}
      onProfileSwitch={() => {
        if (search.report) void navigate({ search: {}, replace: true });
      }}
    />
  );
}
