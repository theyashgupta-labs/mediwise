import { CircleCheck, Clock, Undo2 } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { paymentsMessages } from "@/config/messages/payments";
import { cn } from "@/lib/utils";

type PurchaseStatusProps = {
  status: "waiting" | "paid" | "refunded" | "late";
  credits: number;
  partialRefund: boolean;
  refundUnclear?: boolean;
};

export function PurchaseStatus({
  status,
  credits,
  partialRefund,
  refundUnclear = false,
}: PurchaseStatusProps) {
  const t = paymentsMessages(useT());
  const Icon = status === "paid" ? CircleCheck : status === "refunded" ? Undo2 : Clock;
  return (
    <p
      role="status"
      aria-live="polite"
      className="flex items-start gap-2"
      data-testid={`purchase-status-${status}`}
    >
      <Icon
        className={cn(
          "mt-0.5 size-5 shrink-0",
          status === "paid" ? "text-primary" : "text-muted-foreground",
        )}
        aria-hidden
      />
      {status === "waiting" && t.status.waiting}
      {status === "paid" && t.status.paid(credits)}
      {status === "refunded" &&
        (refundUnclear
          ? t.status.refundUnclear
          : partialRefund
            ? t.status.partialRefund
            : t.status.refunded)}
      {status === "late" && t.status.late}
    </p>
  );
}
