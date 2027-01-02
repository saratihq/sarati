"use client";

import { Check, Minus, TriangleAlert } from "lucide-react";
import type { RunStepInfo } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Sentence, stepIn } from "@/components/TemplateSentence";
import type { FirstRun } from "@/lib/firstRun";
import { linesOf, resultOf, type ToldLine } from "@/lib/runInWords";

const MARKS = {
  done: { Icon: Check, color: "var(--orchestr-success)", ink: "var(--orchestr-ink)" },
  partly: { Icon: TriangleAlert, color: "var(--orchestr-warning)", ink: "var(--orchestr-ink)" },
  not: { Icon: Minus, color: "var(--orchestr-ink-subtle)", ink: "var(--orchestr-ink-muted)" },
} satisfies Record<ToldLine["mark"], unknown>;

/** What a run of a template's workflow did, in the template's words, and what comes next. For one that failed or was cancelled: what was done before that. */
export default function RunInWords({
  plan,
  ran,
  steps,
  outputs,
  ended,
  live,
  onOpenStep,
}: {
  plan: FirstRun;
  /** The document it ran, which the canvas may have left behind since. */
  ran: Record<string, unknown>;
  steps: readonly RunStepInfo[];
  outputs: Record<string, unknown> | undefined;
  ended: "completed" | "failed" | "cancelled";
  /** Whether the workflow is published, which ends what the template says comes next. */
  live: boolean;
  onOpenStep: (nodeId: string, field?: string) => void;
}) {
  const completed = ended === "completed";
  const told = linesOf(plan, steps, completed, (id) => stepIn(ran, id)?.name || id);
  const result = completed ? resultOf(plan, outputs, told) : undefined;
  // Said with what it came to, a step that wasn't needed isn't news.
  const lines = result ? told.filter((line) => line.mark !== "not") : told;
  const next = completed && !live ? plan.next : undefined;
  const opens = next?.opens;
  // Steps the template didn't bring may have done something it can't tell of.
  const nothing = ended === "failed" && lines.length === 0 && !plan.addedSteps;

  return (
    <div className="mt-2.5 text-[12px] leading-[18px]" style={{ color: "var(--orchestr-ink-muted)" }}>
      {nothing && <p className="m-0">Nothing was done before that.</p>}
      {!completed && lines.length > 0 && <p className="m-0 mb-1.5">Done before that:</p>}
      {lines.length > 0 && (
        <ul className="list-none m-0 p-0 flex flex-col gap-1.5">
          {lines.map(({ mark, nodeId, sentence }, i) => {
            const { Icon, color, ink } = MARKS[mark];
            return (
              <li key={i} className="flex items-start gap-2" style={{ color: ink }}>
                <Icon size={14} aria-hidden className="shrink-0 mt-0.5" style={{ color }} />
                <span className="min-w-0 break-words">
                  <Sentence sentence={sentence} nodeId={nodeId} ran={ran} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {!completed && lines.length > 0 && <p className="m-0 mt-2.5">Another run does this again.</p>}
      {result && <p className="m-0 mt-2.5 break-words">{result}</p>}
      {next?.says && <p className="m-0 mt-2.5 break-words">{next.says}</p>}
      {opens && (
        <div className="flex justify-end mt-3">
          <Button variant="ai" size="sm" onClick={() => onOpenStep(opens.node_id, opens.field)}>
            {opens.label}
          </Button>
        </div>
      )}
    </div>
  );
}
