import { type ReactNode, useLayoutEffect, useRef } from "react";
import { runQuietLoad } from "@/common/utils/reload-new-build";

export type PrintFailure = "import" | "layout";

type PagedExportProps = {
  children: ReactNode;
  footer: ReactNode;
  onPaged?: () => void;
  onFailure: (failure: PrintFailure) => void;
};

export function PagedExport({ children, footer, onPaged, onFailure }: PagedExportProps) {
  const source = useRef<HTMLDivElement>(null);
  const pages = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    let live = true;
    async function prepare() {
      let failure: PrintFailure = "import";
      try {
        const { paginate } = await runQuietLoad(() => import("../config/paginate"));
        if (!live) return;
        failure = "layout";
        await document.fonts?.ready;
        if (!live || !source.current || !pages.current) return;
        paginate(source.current, pages.current);
        onPaged?.();
      } catch {
        if (live) onFailure(failure);
      }
    }
    void prepare();
    return () => {
      live = false;
    };
  });

  return (
    <div data-paged aria-hidden className="text-[9pt] leading-snug">
      <div
        ref={source}
        data-testid="export-source"
        inert
        className="pointer-events-none fixed top-0 -left-[10000px] w-[186mm] print:hidden"
      >
        <div data-flow className="space-y-4">
          {children}
        </div>
        <div
          data-page
          className="flex min-h-[250mm] flex-col gap-3 break-after-page last:break-after-auto"
        >
          <div data-page-body />
          {footer}
        </div>
      </div>
      <div
        ref={pages}
        data-testid="export-pages"
        className="pointer-events-none fixed top-0 -left-[10000px] w-[186mm] print:static"
      />
    </div>
  );
}
