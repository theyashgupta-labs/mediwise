import { getRouteApi, Link } from "@tanstack/react-router";
import { Button } from "@/common/components/controls/button";
import { LoadingState } from "@/common/components/loading-layout";
import { useT } from "@/common/hooks/use-locale";
import { AuthCard } from "../components/auth-card";
import { useNativeCallback } from "../hooks/use-auth";

const route = getRouteApi("/auth/callback");

export function CallbackContainer() {
  const { callbackNext } = route.useRouteContext();
  const timedOut = useNativeCallback(callbackNext);
  const t = useT().auth;
  if (!timedOut) return <LoadingState variant="page" />;

  return (
    <main
      className="grid min-h-svh place-items-center p-4"
      role="alert"
      data-callback-recovery=""
    >
      <AuthCard title={t.callbackTimedOut}>
        <Button asChild size="lg">
          <Link to="/login" replace state={{ signInRequired: true }}>
            {t.goToSignIn}
          </Link>
        </Button>
      </AuthCard>
    </main>
  );
}
