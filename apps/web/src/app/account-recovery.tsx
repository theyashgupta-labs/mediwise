import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/common/hooks/use-locale";
import { createListeners } from "@/common/utils/listeners";

const { subscribe, notify } = createListeners();
type Recovery = { messageKey: "accountChanged" | "loginStalled"; retry: () => void };
let recovery: Recovery | undefined;

export function setAccountRecovery(next?: Recovery) {
  document.body.toggleAttribute("data-account-paused", Boolean(next));
  recovery = next;
  notify();
}

export function AccountRecovery() {
  const state = useSyncExternalStore(subscribe, () => recovery);
  const t = useT().common;
  if (!state) return null;
  return createPortal(
    <main
      data-account-recovery=""
      className="pointer-events-auto grid min-h-dvh place-content-center justify-items-center gap-4 bg-background p-6 text-center"
    >
      <p role="alert">{t[state.messageKey]}</p>
      <button
        type="button"
        className="h-10 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid"
        onClick={state.retry}
      >
        {t.reloadPage}
      </button>
    </main>,
    document.body,
  );
}
