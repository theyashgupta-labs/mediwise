import { createFileRoute } from "@tanstack/react-router";
import { CallbackContainer, finishOAuth } from "@/modules/auth";

export const Route = createFileRoute("/auth/callback")({
  beforeLoad: finishOAuth,
  component: CallbackContainer,
});
