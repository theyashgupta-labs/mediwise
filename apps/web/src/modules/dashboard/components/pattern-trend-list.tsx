import { StatusBadge } from "@/common/components/status-badge";
import { useT } from "@/common/hooks/use-locale";
import { dashboardMessages } from "@/config/messages/dashboard";
import { trendsMessages } from "@/config/messages/trends";
import { cn } from "@/lib/utils";
import type { PatternTrend } from "../types";
import { MarkerChipList } from "./marker-chip-list";

type PatternTrendListProps = {
  patterns: PatternTrend[];
  clearedConflicts?: string[];
};

export function PatternTrendList({ patterns, clearedConflicts }: PatternTrendListProps) {
  const catalog = useT();
  const { patterns: text, disputedReadings } = dashboardMessages(catalog);
  return (
    <ul className="divide-y">
      {patterns.map((pattern) => {
        const cleared = pattern.change === "cleared";
        const disputed = cleared && clearedConflicts?.includes(pattern.key);
        return (
          <li key={pattern.key} data-testid="pattern-row" className="space-y-2 px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className={cn("font-medium", cleared && "text-muted-foreground")}>
                {pattern.name}
              </span>
              {!cleared && <StatusBadge status={pattern.severity} />}
              {pattern.change && (
                <span className="text-sm text-muted-foreground">
                  {disputed ? trendsMessages(catalog).conflict : text.change[pattern.change]}
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">{pattern.description}</p>
            {!cleared && pattern.disputed && (
              <p className="text-sm text-muted-foreground">{disputedReadings}</p>
            )}
            {!cleared && <MarkerChipList label={text.markers} markers={pattern.matched} />}
          </li>
        );
      })}
    </ul>
  );
}
