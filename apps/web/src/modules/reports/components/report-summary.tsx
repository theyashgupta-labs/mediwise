import { Info } from "lucide-react";
import { useState } from "react";
import { useT } from "@/common/hooks/use-locale";
import { reportMessages } from "@/config/messages/report";
import { ScoreRing } from "@/common/components/score-ring";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { panelLabel } from "../config/report";
import type { ReportDetail } from "../types";

type ReportSummaryProps = {
  header: ReportDetail["header"];
  verdict: string | null;
};

export function ReportSummary({ header, verdict }: ReportSummaryProps) {
  const t = reportMessages(useT());
  const { measured, core } = header.coverage;
  const tier = header.tier ? t.summary.tiers[header.tier] : undefined;
  const [formulaOpen, setFormulaOpen] = useState(false);
  if (header.score === null && !verdict) return null;
  return (
    <section
      aria-labelledby="verdict"
      className="flex max-w-3xl flex-col items-start gap-5 sm:flex-row sm:gap-8"
    >
      <div className="min-w-0 max-w-full space-y-2 sm:flex-1">
        <h2 id="verdict" className="max-w-measure text-xl text-pretty sm:text-2xl">
          {verdict ?? t.summary.score(header.score)}
        </h2>
        {verdict && /\p{Nd}/u.test(verdict.split(/[.।]/, 1)[0] ?? "") && (
          <p className="max-w-measure text-sm text-pretty text-muted-foreground">
            {t.summary.verdictHint}
          </p>
        )}
        {header.score !== null && (
          <Tooltip open={formulaOpen} onOpenChange={setFormulaOpen}>
            <TooltipTrigger
              onClick={(event) => {
                event.preventDefault();
                setFormulaOpen((open) => !open);
              }}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-sm text-left text-sm text-muted-foreground underline decoration-dotted underline-offset-4 outline-none focus-visible:ring-[3px] focus-visible:ring-ring md:min-h-0"
            >
              {t.summary.coverage(panelLabel(header.coverage, header.capped), measured, core)}
              <Info className="size-3.5 shrink-0" aria-hidden />
            </TooltipTrigger>
            <TooltipContent className="max-w-xs text-pretty">{header.formula}</TooltipContent>
          </Tooltip>
        )}
        {header.score !== null && header.capped && (
          <p className="flex items-start gap-2 rounded-lg bg-muted px-3 py-2 text-sm">
            <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            {t.summary.capped(measured, core)}
          </p>
        )}
      </div>
      {header.score !== null && tier && (
        <ScoreRing score={header.score} tier={tier} size="sm" className="shrink-0" />
      )}
    </section>
  );
}
