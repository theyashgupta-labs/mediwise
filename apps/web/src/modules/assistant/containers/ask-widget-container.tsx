import { useRouter, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { LoadingState } from "@/common/components/loading-state";
import { useT } from "@/common/hooks/use-locale";
import { assistantMessages } from "@/config/messages/assistant";
import { runQuietLoad } from "@/common/utils/reload-new-build";
import { SheetTitle } from "@/components/ui/sheet";
import { useMe } from "@/modules/me";
import { AskLauncher } from "../components/ask-launcher";
import { AskPanel } from "../components/ask-panel";
import { OpenAskContext, type AskPrefill } from "../hooks/use-open-ask";
import type { AskThreadContainer } from "./ask-thread-container";

type ThreadModule = { default: typeof AskThreadContainer };

let loaded: ThreadModule | undefined;

async function loadThread() {
  const module = await import("./ask-thread-container");
  loaded = { default: module.AskThreadContainer };
  return loaded;
}

/** Resolve a preloaded thread synchronously so React skips the Suspense fallback on first open. */
function threadModule(): Promise<ThreadModule> {
  const module = loaded;
  if (!module) return loadThread();
  return {
    then(resolve: (value: ThreadModule) => void) {
      resolve(module);
    },
  } as unknown as Promise<ThreadModule>;
}

const LazyThread = lazy(threadModule);

type AskWidgetContainerProps = { children: ReactNode };

export function AskWidgetContainer({ children }: AskWidgetContainerProps) {
  const t = assistantMessages(useT());
  const me = useMe();
  const router = useRouter();
  const path = useRouterState({ select: (state) => state.location.pathname });
  const opener = useRef<HTMLElement | null>(null);
  const [opened, setOpened] = useState<(AskPrefill & { path: string }) | null>(null);
  if (opened && opened.path !== path) setOpened(null);

  /**
   * Opens the widget on the current page.
   *
   * @remarks It reads the path when called: an identity that changed on navigation re-rendered each `useOpenAsk` page.
   */
  const open = useCallback(
    (prefill?: AskPrefill) => {
      const active = document.activeElement;
      opener.current = prefill && active instanceof HTMLButtonElement ? active : null;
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
    const preload = () => void runQuietLoad(loadThread).catch(() => undefined);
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
          onCloseAutoFocus={(event) => {
            const target = opener.current;
            opener.current = null;
            if (!target?.isConnected) return;
            target.focus({ preventScroll: true });
            if (document.activeElement === target) event.preventDefault();
          }}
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
            <LazyThread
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
