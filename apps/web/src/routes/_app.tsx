import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/layouts/app-shell";
import { loadApp } from "@/layouts/load-app";
import { requireSession } from "@/modules/auth";

export const Route = createFileRoute("/_app")({
  beforeLoad: requireSession,
  loader: loadApp,
  component: AppShell,
});
