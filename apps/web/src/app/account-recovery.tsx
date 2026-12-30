import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/common/components/controls/button";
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
      <Button onClick={state.retry}>{t.reloadPage}</Button>
    </main>,
    document.body,
  );
}
