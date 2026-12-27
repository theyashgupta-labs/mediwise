import { Link, type ErrorComponentProps } from "@tanstack/react-router";
import { useT } from "@/common/hooks/use-locale";

type RouteMessageProps = {
  title: string;
  body?: string;
};

function RouteMessage({ title, body }: RouteMessageProps) {
  const t = useT();
  return (
    <div className="[#root>&]:p-6 [#root>&]:pt-[calc(--spacing(6)+var(--safe-top))]">
      <section className="flex flex-col items-start gap-4 rounded-xl border border-dashed bg-card px-6 py-10 sm:px-10">
        <div className="space-y-1.5">
          <h1 className="text-lg font-medium">{title}</h1>
          {body && <p className="max-w-measure text-muted-foreground">{body}</p>}
        </div>
        <Link
          to="/"
          className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg border border-transparent bg-primary bg-clip-padding px-4 text-sm font-semibold tracking-[-0.005em] whitespace-nowrap text-primary-foreground normal-case shadow-(--shadow-control) transition-[color,background-color,border-color,box-shadow,transform,filter] duration-(--duration-fast) ease-standard outline-none select-none hover:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_8%)] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:bg-[color-mix(in_oklch,var(--primary),var(--foreground)_14%)] active:shadow-none motion-safe:active:translate-y-px motion-reduce:transition-none"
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
    return <RouteMessage title={t.shell.routeError} />;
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
