import { useT } from "@/common/hooks/use-locale";
import { dashboardMessages } from "@/config/messages/dashboard";
import { trendsMessages } from "@/config/messages/trends";
import type { Dashboard, RetestDate, RetestRow, Suggestion } from "../types";
import { DoctorList } from "./doctor-list";
import { NextSteps } from "./next-steps";
import { PatternTrendList } from "./pattern-trend-list";
import { RetestList } from "./retest-list";
import { SuggestionRow } from "./suggestion-row";

type DashboardStepsProps = {
  vertical: boolean;
  suggestions: Suggestion[];
  patterns: Dashboard["patterns"];
  conflicts?: Dashboard["conflicts"];
  retests: RetestRow[];
  onAddToCalendar: (marker: RetestDate) => void;
};

function SuggestionList({ suggestions }: { suggestions: Suggestion[] }) {
  return (
    <ul className="divide-y">
      {suggestions.map((suggestion) => (
        <SuggestionRow key={suggestion.rank} suggestion={suggestion} />
      ))}
    </ul>
  );
}

export function DashboardSteps({
  vertical,
  suggestions,
  patterns,
  conflicts,
  retests,
  onAddToCalendar,
}: DashboardStepsProps) {
  const catalog = useT();
  const text = dashboardMessages(catalog);
  const ofKind = (...kinds: Suggestion["kind"][]) =>
    suggestions.filter(({ kind }) => kinds.includes(kind));
  const doctor = ofKind("doctor_now", "doctor_soon");
  const habits = ofKind("habit");
  const questions = ofKind("supplement_ask").map((suggestion) => {
    const { date, markerKeys } = suggestion;
    const disputed = conflicts?.markers.some(
      (row) => row.date === date && markerKeys.includes(row.markerKey),
    );
    return disputed
      ? {
          ...suggestion,
          title: trendsMessages(catalog).conflict,
          why: text.suggestion.conflictQuestion,
        }
      : suggestion;
  });
  return (
    <NextSteps
      vertical={vertical}
      tabs={[
        {
          value: "doctor",
          label: text.doctor.title,
          count: doctor.length,
          source: text.doctor.source,
          note: text.suggestion.disclaimer,
          body: <DoctorList suggestions={doctor} />,
        },
        {
          value: "patterns",
          label: text.patterns.title,
          count: patterns.length,
          source: text.patterns.source,
          note: text.suggestion.disclaimer,
          body: (
            <PatternTrendList patterns={patterns} clearedConflicts={conflicts?.clearedPatterns} />
          ),
        },
        {
          value: "habits",
          label: text.habits.habits,
          count: habits.length,
          source: text.habits.source,
          note: text.suggestion.disclaimer,
          body: <SuggestionList suggestions={habits} />,
        },
        {
          value: "questions",
          label: text.habits.questions,
          count: questions.length,
          source: text.habits.source,
          note: text.suggestion.disclaimer,
          body: <SuggestionList suggestions={questions} />,
        },
        {
          value: "retests",
          label: text.retest.title,
          count: retests.length,
          source: text.retest.source,
          note: text.retest.askDoctor,
          body: (
            <RetestList retests={retests} today={new Date()} onAddToCalendar={onAddToCalendar} />
          ),
        },
      ]}
    />
  );
}
