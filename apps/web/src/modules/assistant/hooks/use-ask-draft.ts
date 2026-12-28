import { useState } from "react";
import { askDraft } from "../config/ask-draft";

export function useAskDraft(
  profileId: string | undefined,
  prefill: string | undefined,
  restorePanel = false,
) {
  const [draft, setDraft] = useState(() => {
    const panel = restorePanel ? askDraft.get() : undefined;
    return panel ?? { profileId, value: prefill ?? "" };
  });
  const [shownPrefill, setShownPrefill] = useState(prefill);
  if (prefill !== shownPrefill) setShownPrefill(prefill);
  if (profileId && draft.profileId && profileId !== draft.profileId) {
    setDraft({ profileId, value: "" });
  } else if (prefill && prefill !== shownPrefill) {
    setDraft({ profileId, value: prefill });
  } else if (profileId && !draft.profileId) {
    setDraft({ profileId, value: draft.value });
  }

  return {
    draft: draft.profileId === profileId ? draft.value : "",
    setDraft: (value: string) => setDraft({ profileId, value }),
  };
}
