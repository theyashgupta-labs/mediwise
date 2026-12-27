import { Section } from "@/common/components/section";
import { useT } from "@/common/hooks/use-locale";
import { reportsMessages } from "@/config/messages/reports";
import { Button } from "@/common/components/controls/button";
import { openedText, shareDate } from "../config/share";
import type { ShareLink } from "../types";

type ShareListProps = {
  links: ShareLink[];
  endingId?: string;
  onEnd: (id: string) => void;
};

export function ShareList({ links, endingId, onEnd }: ShareListProps) {
  const t = reportsMessages(useT());
  if (links.length === 0) return null;
  return (
    <Section id="shared-links" title={t.share.listTitle} description={t.share.listDescription}>
      <ul data-card className="divide-y overflow-hidden rounded-xl border bg-card">
        {links.map((link) => (
          <li
            key={link.id}
            className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <p className="font-medium">{t.share.listEndsOn(shareDate(link.expiresAt))}</p>
              <p className="text-sm text-muted-foreground">
                {t.share.madeOn(shareDate(link.createdAt))}{" "}
                {openedText(link.openCount, link.lastOpenedAt)}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onEnd(link.id)}
              disabled={endingId === link.id}
            >
              {endingId === link.id ? t.share.ending : t.share.end}
            </Button>
          </li>
        ))}
      </ul>
    </Section>
  );
}
