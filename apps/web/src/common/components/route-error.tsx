import { Link, type ErrorComponentProps } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { Button } from "@/common/components/controls/button";
import { EmptyState } from "@/common/components/empty-state";
import { NotFoundState } from "@/common/components/not-found-state";
import { useT } from "@/common/hooks/use-locale";

const pagePadding = "[#root>&]:p-6 [#root>&]:pt-[calc(--spacing(6)+var(--safe-top))]";

export function RouteNotFound() {
  return (
    <div className={pagePadding}>
      <NotFoundState />
    </div>
  );
}

const chunkError = /dynamically imported module|Importing a module script failed/;

export function RouteError({ error }: ErrorComponentProps) {
  const t = useT();
  if (!chunkError.test(String(error))) {
    return (
      <div className={pagePadding}>
        <EmptyState
          level={1}
          icon={CircleAlert}
          title={t.shell.routeError}
          action={
            <Button asChild>
              <Link to="/">{t.shell.notFound.home}</Link>
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <main role="alert" className="p-6 [#root>&]:pt-[calc(--spacing(6)+var(--safe-top))]">
      <h1>{t.common.newVersion}</h1>
      <button
        type="button"
        className="mt-4 rounded-md border px-4 py-2"
        onClick={() => location.reload()}
      >
        {t.shell.update.action}
      </button>
    </main>
  );
}
