import { createFileRoute } from "@tanstack/react-router";
import { DashboardContainer, loadDashboard } from "@/modules/dashboard";

export const Route = createFileRoute("/_app/")({
  loader: loadDashboard,
  component: DashboardContainer,
});
