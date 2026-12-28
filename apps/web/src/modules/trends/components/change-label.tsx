import { ArrowDown, ArrowRight, ArrowUp } from "lucide-react";
import { useLocale } from "@/common/hooks/use-locale";
import { cn } from "@/lib/utils";
import { formatChange, roundedChange } from "../config/trends";
import type { Change } from "../types";

type ChangeLabelProps = {
  change: Change;
  precision: number;
  unit: string | null;
  stable?: boolean;
  className?: string;
};

export function ChangeLabel({ change, precision, unit, stable, className }: ChangeLabelProps) {
  useLocale();
  const { absolute } = roundedChange(change, precision);
  const Arrow = absolute === 0 ? ArrowRight : absolute > 0 ? ArrowUp : ArrowDown;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 font-mono text-sm font-medium whitespace-nowrap",
        className,
      )}
    >
      {!stable && <Arrow className="size-4 shrink-0" aria-hidden />}
      {formatChange(change, precision, unit, stable)}
    </span>
  );
}
