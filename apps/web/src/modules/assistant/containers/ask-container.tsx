import { useEffect } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { clearAskDraft } from "../config/ask-draft";
import { AskThreadContainer } from "./ask-thread-container";

const route = getRouteApi("/_app/ask");

export function AskContainer() {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  useEffect(clearAskDraft, []);
  useEffect(() => {
    if ("q" in search) {
      void navigate({ search: { report: search.report }, replace: true });
    }
  }, [navigate, search]);

  return (
    <AskThreadContainer
      variant="page"
      reportId={search.report}
      prefill={search.q}
      restorePanel={!("q" in search)}
      onProfileSwitch={() => {
        if (search.report) void navigate({ search: {}, replace: true });
      }}
    />
  );
}
