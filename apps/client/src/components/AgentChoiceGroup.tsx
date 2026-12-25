"use client";

import { useId, type ReactNode } from "react";
import { ChoiceCard } from "@/components/ChoiceCard";
import { CHOICE_TITLE, type AgentChoice } from "@/lib/mcpConnect";

/** What an agent may do, as one radio group: build workflows, or only call the published ones. */
export function AgentChoiceGroup({
  labelledBy,
  choice,
  onChoose,
  held,
  invokeExtra,
}: {
  labelledBy: string;
  choice: AgentChoice;
  onChoose: (choice: AgentChoice) => void;
  held: boolean;
  /** Shown under the workflow-tools choice. */
  invokeExtra?: ReactNode;
}) {
  const name = useId();
  const card = (value: AgentChoice) => ({
    type: "radio" as const,
    name,
    value,
    checked: value === choice,
    title: CHOICE_TITLE[value],
    held,
    onChange: () => onChoose(value),
  });
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="grid gap-1.5">
      <ChoiceCard {...card("build")}>
        Read, create and edit workflows, and test them with dry runs. Reads in a dry run are real.
      </ChoiceCard>
      <ChoiceCard {...card("invoke")} extra={invokeExtra}>
        Workflows you publish that start with the “Called by another workflow” trigger and have a description become its tools. Each call runs the live workflow for real. It can’t read or edit anything.
      </ChoiceCard>
    </div>
  );
}
