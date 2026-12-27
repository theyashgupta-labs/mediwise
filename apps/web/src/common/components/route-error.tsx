import { Link, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { useT } from "@/common/hooks/use-locale";
import { userRetry } from "@/common/utils/user-retry";

type RouteMessageProps = {
  title: string;
  body?: string;
  retry?: boolean;
};

function RouteMessage({ title, body, retry }: RouteMessageProps) {
  const router = useRouter();
  const t = useT();
  return (
    <div
      data-testid="route-message"
      className="[#root>&]:p-6 [#root>&]:pt-[calc(--spacing(6)+var(--safe-top))]"
    >
      <section
        data-card
        className="flex flex-col items-start gap-4 rounded-xl border border-dashed bg-card px-6 py-10 sm:px-10"
      >
        <div className="space-y-1.5">
          <h1 className="text-lg font-medium">{title}</h1>
          {body && <p className="max-w-measure text-muted-foreground">{body}</p>}
        </div>
        {retry && (
          <button
            type="button"
            className="rounded-md border px-4 py-2"
            onClick={() => {
              userRetry.notify();
              void router.invalidate();
            }}
          >
            {t.common.retry}
          </button>
        )}
        <Link
          to="/"
          className="relative inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-transparent font-medium whitespace-nowrap outline-none select-none transition-[color,background-color,border-color,box-shadow,transform] duration-(--duration-fast) ease-standard focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid disabled:pointer-events-none disabled:opacity-50 aria-busy:cursor-progress aria-disabled:not-aria-busy:pointer-events-none aria-disabled:not-aria-busy:opacity-50 motion-reduce:transition-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 bg-primary text-primary-foreground shadow-(--shadow-control) hover:bg-primary-hover motion-safe:active:translate-y-px active:shadow-none h-10 px-4 text-sm"
        >
          {t.shell.notFound.home}
        </Link>
      </section>
    </div>
  );
}

export function RouteNotFound() {
  const t = useT();
  return <RouteMessage title={t.shell.notFound.title} body={t.shell.notFound.body} />;
}

const chunkError = /dynamically imported module|Importing a module script failed/;

export function RouteError({ error }: ErrorComponentProps) {
  const t = useT();
  if (!chunkError.test(String(error))) {
    return <RouteMessage title={t.shell.routeError} retry />;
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
