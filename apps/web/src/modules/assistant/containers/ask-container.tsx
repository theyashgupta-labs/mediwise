import { useEffect, useState } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { askDraft, clearAskDraft } from "../config/ask-draft";
import { AskThreadContainer } from "./ask-thread-container";

const route = getRouteApi("/_app/ask");

export function AskContainer() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [draft] = useState(() => ("q" in search ? undefined : askDraft.get()));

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
      prefill={search.q ?? draft}
      onProfileSwitch={() => {
        if (search.report) void navigate({ search: {}, replace: true });
      }}
    />
  );
}
