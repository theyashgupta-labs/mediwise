import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/common/components/controls/button";
import { useT } from "@/common/hooks/use-locale";
import { createListeners } from "@/common/utils/listeners";

const { subscribe, notify } = createListeners();
let retry: (() => void) | undefined;

export function setAccountRecovery(action?: () => void) {
  document.body.toggleAttribute("data-account-paused", Boolean(action));
  retry = action;
  notify();
}

export function AccountRecovery() {
  const action = useSyncExternalStore(subscribe, () => retry);
  const t = useT().common;
  if (!action) return null;
  return createPortal(
    <main
      data-account-recovery=""
      className="grid min-h-dvh place-content-center justify-items-center gap-4 bg-background p-6 text-center"
    >
      <p role="alert">{t.accountChanged}</p>
      <Button onClick={action}>{t.reloadPage}</Button>
    </main>,
    document.body,
  );
}
