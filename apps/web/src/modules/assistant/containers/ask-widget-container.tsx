import { lazyRouteComponent, useRouter, useRouterState } from "@tanstack/react-router";
import { Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { LoadingState } from "@/common/components/loading-state";
import { useT } from "@/common/hooks/use-locale";
import { runQuietLoad } from "@/common/utils/reload-new-build";
import { SheetTitle } from "@/components/ui/sheet";
import { useMe } from "@/modules/me";
import { AskLauncher } from "../components/ask-launcher";
import { AskPanel } from "../components/ask-panel";
import { OpenAskContext, type AskPrefill } from "../hooks/use-open-ask";

const AskThreadContainer = lazyRouteComponent(
  () => import("./ask-thread-container"),
  "AskThreadContainer",
);

function preloadThread() {
  return AskThreadContainer.preload?.();
}

type AskWidgetContainerProps = { children: ReactNode };

export function AskWidgetContainer({ children }: AskWidgetContainerProps) {
  const t = useT().assistant;
  const me = useMe();
  const router = useRouter();
  const path = useRouterState({ select: (state) => state.location.pathname });
  const [opened, setOpened] = useState<(AskPrefill & { path: string }) | null>(null);
  /**
   * Opens the widget on the current page.
   *
   * @remarks
   * It reads the path when called: an identity that changed on navigation re-rendered each `useOpenAsk` page.
   */
  const open = useCallback(
    (prefill: AskPrefill = {}) => {
      void preloadThread();
      setOpened({ ...prefill, path: router.state.location.pathname });
    },
    [router],
  );
  const dropReport = useCallback(
    () => setOpened((current) => current && { ...current, report: undefined }),
    [],
  );
  const shown = (me.data?.assistant.enabled ?? false) && path !== "/ask";

  useEffect(() => {
    if (!shown) return;
    const preload = () => void runQuietLoad(preloadThread);
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(preload);
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(preload, 1000);
    return () => window.clearTimeout(timer);
  }, [shown]);

  return (
    <OpenAskContext value={open}>
      {children}
      {shown && (
        <AskPanel
          open={opened?.path === path}
          trigger={<AskLauncher />}
          onOpenChange={(next) => (next ? open() : setOpened(null))}
        >
          <Suspense
            fallback={
              <>
                <SheetTitle className="sr-only">{t.title}</SheetTitle>
                <LoadingState variant="list" />
              </>
            }
          >
            <AskThreadContainer
              variant="panel"
              reportId={opened?.report}
              prefill={opened?.q}
              onProfileSwitch={dropReport}
            />
          </Suspense>
        </AskPanel>
      )}
    </OpenAskContext>
  );
}
