import { CircleAlert, RotateCw } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { userRetry } from "@/common/utils/user-retry";
import { Button } from "@/common/components/controls/button";

type ErrorStateProps = {
  level?: 1;
  message: string;
  onRetry: () => void;
};

export function ErrorState({ level, message, onRetry }: ErrorStateProps) {
  const t = useT();
  const Message = level === 1 ? "h1" : "p";

  function retry() {
    userRetry.notify();
    onRetry();
  }

  return (
    <section
      role="alert"
      data-card
      className="flex flex-col items-start gap-4 rounded-xl border bg-card px-6 py-8 sm:flex-row sm:items-center sm:justify-between"
    >
      <Message className="flex items-start gap-3">
        <CircleAlert className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden />
        {message}
      </Message>
      <Button variant="outline" onClick={retry}>
        <RotateCw aria-hidden />
        {t.common.retry}
      </Button>
    </section>
  );
}
