import { CreditCard } from "lucide-react";
import { useState } from "react";
import { EmptyState } from "@/common/components/empty-state";
import { ErrorState } from "@/common/components/error-state";
import { LoadingState } from "@/common/components/loading-state";
import { useT } from "@/common/hooks/use-locale";
import { paymentsMessages } from "@/config/messages/payments";
import { ProblemError } from "@/common/utils/problem-error-class";
import { PackList } from "../components/pack-list";
import { PurchaseStatus } from "../components/purchase-status";
import { useBuyPack, useOrder, usePacks } from "../hooks/use-payments";

type BuyCreditsContainerProps = {
  returnedOrderId?: string;
};

export function BuyCreditsContainer({ returnedOrderId }: BuyCreditsContainerProps) {
  const t = paymentsMessages(useT());
  const packs = usePacks();
  const buy = useBuyPack();
  const [checkoutOrderId, setCheckoutOrderId] = useState<string>();
  const [hiddenRefundId, setHiddenRefundId] = useState<string>();
  const orderId = checkoutOrderId ?? returnedOrderId;
  const order = useOrder(orderId);
  const status = order.data?.status;
  const finalStatus = status === "paid" || status === "refunded" ? status : undefined;
  const showCheckError = order.isError && !finalStatus;
  const hideRefund = status === "refunded" && order.data?.id === hiddenRefundId;

  function onBuy(packId: string) {
    if (status === "refunded" || order.isPending) setHiddenRefundId(orderId);
    buy.mutate(packId, {
      onSuccess: (id) => {
        if (id) setCheckoutOrderId(id);
      },
    });
  }

  return (
    <section className="space-y-6">
      {packs.isPending ? (
        <LoadingState variant="card" />
      ) : packs.isError ? (
        <ErrorState message={t.buy.loadError} onRetry={() => packs.refetch()} />
      ) : !packs.data.length ? (
        <EmptyState icon={CreditCard} title={t.buy.title} body={t.buy.empty} />
      ) : (
        <>
          <h2 className="text-xl font-medium">{t.buy.title}</h2>
          {packs.data.some((pack) => pack.readsPaused) && (
            <p className="text-muted-foreground">{t.buy.readsPaused}</p>
          )}
          <PackList
            packs={packs.data}
            buyingPackId={buy.isPending ? buy.variables : undefined}
            onBuy={onBuy}
          />
        </>
      )}
      {buy.isError && (
        <p role="alert" className="text-destructive">
          {buy.error instanceof ProblemError ? buy.error.message : t.buy.checkoutError}
        </p>
      )}
      {order.isLoading && <LoadingState variant="card" />}
      {showCheckError && (
        <ErrorState
          message={t.status.checkError}
          onRetry={() => {
            setHiddenRefundId(undefined);
            return order.retry();
          }}
        />
      )}
      {order.data && !showCheckError && !buy.isPending && !hideRefund && (
        <PurchaseStatus
          status={finalStatus ?? (order.late ? "late" : "waiting")}
          credits={order.data.credits}
          partialRefund={order.data.partialRefund}
          refundUnclear={order.data.refundUnclear}
        />
      )}
    </section>
  );
}
