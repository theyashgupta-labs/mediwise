import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useT } from "@/common/hooks/use-locale";
import { dashboardMessages } from "@/config/messages/dashboard";
import { Button } from "@/common/components/controls/button";

export function TrendsLink() {
  const text = dashboardMessages(useT());
  return (
    <Button asChild variant="link" size="sm" className="px-0 has-[>svg:first-child]:pl-0">
      <Link to="/trends" data-testid="block-detail-link">
        {text.trendsLink}
        <ChevronRight aria-hidden />
      </Link>
    </Button>
  );
}
