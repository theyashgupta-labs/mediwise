import { Link } from "@tanstack/react-router";
import { Upload } from "lucide-react";
import { Button } from "@/common/components/controls/button";
import { useT } from "@/common/hooks/use-locale";
import { dashboardMessages } from "@/config/messages/dashboard";

export function UploadButton() {
  const t = dashboardMessages(useT());
  return (
    <Button asChild>
      <Link to="/reports/upload">
        <Upload aria-hidden />
        {t.upload}
      </Link>
    </Button>
  );
}
