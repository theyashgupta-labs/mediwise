import { useRouter, useRouterState } from "@tanstack/react-router";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { LoadingState } from "@/common/components/loading-state";
import { useT } from "@/common/hooks/use-locale";
import { runQuietLoad } from "@/common/utils/reload-new-build";
import { SheetTitle } from "@/components/ui/sheet";
import { useMe } from "@/modules/me";
import { AskLauncher } from "../components/ask-launcher";
import { AskPanel } from "../components/ask-panel";
import { OpenAskContext, type AskPrefill } from "../hooks/use-open-ask";
import type { AskThreadContainer } from "./ask-thread-container";

let loaded: typeof AskThreadContainer | undefined;

async function loadThread() {
  const module = await import("./ask-thread-container");
  loaded = module.AskThreadContainer;
  return { default: loaded };
}

const LazyThread = lazy(loadThread);

/** Pin the thread above Suspense so a later render cannot remount it and erase the draft. */
function usePinnedThread() {
  return useState(() => loaded ?? LazyThread)[0];
}

type PanelThreadProps = ComponentProps<typeof AskThreadContainer> & { fallback: ReactNode };

function PanelThread({ fallback, ...props }: PanelThreadProps) {
  const Thread = usePinnedThread();
  return (
    <Suspense fallback={fallback}>
      <Thread {...props} />
    </Suspense>
  );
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
   * @remarks It reads the path when called: an identity that changed on navigation re-rendered each `useOpenAsk` page.
   */
  const open = useCallback(
    (prefill: AskPrefill = {}) => setOpened({ ...prefill, path: router.state.location.pathname }),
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
          onOpenChange={(next) => (next ? open() : setOpened(null))}
        >
          <PanelThread
            variant="panel"
            reportId={opened?.report}
            prefill={opened?.q}
            onProfileSwitch={dropReport}
            fallback={
              <>
                <SheetTitle className="sr-only">{t.title}</SheetTitle>
                <LoadingState variant="list" />
              </>
            }
          />
        </AskPanel>
      )}
    </OpenAskContext>
  );
}
