"use client";

import { shortStepName } from "@/lib/stepName";
import { STEP_NAME, type MissingField } from "@/lib/workflow-validation";
import HeaderNote from "./HeaderNote";

const NAMED = 2;

interface StepWithGaps {
  name: string;
  labels: string[];
}

function byStep(missing: MissingField[]): StepWithGaps[] {
  const steps = new Map<string, StepWithGaps>();
  for (const { nodeId, nodeName, label } of missing) {
    const step = steps.get(nodeId);
    if (step) step.labels.push(label);
    else steps.set(nodeId, { name: nodeName, labels: [label] });
  }
  return [...steps.values()];
}

/** The fields a save still waits for, on one line: by name while they are few, else how many. It opens the first step with one. */
export default function MissingFields({ missing, onOpen }: { missing: MissingField[]; onOpen: (nodeId: string) => void }) {
  const steps = byStep(missing);
  const named = missing.length <= NAMED;
  const what = missing.some(({ field }) => field === STEP_NAME) ? "fields to fix" : "required fields missing";
  const whole = steps.map(({ name, labels }) => `${name}: ${labels.join(", ")}`);
  return (
    <HeaderNote
      onClick={() => onOpen(missing[0].nodeId)}
      title={["Fill in to save:", ...whole].join("\n")}
      aria-label={named ? `Fill in to save: ${whole.join(" · ")}` : undefined}
    >
      {named
        ? `Fill in to save: ${steps.map(({ name, labels }) => `${shortStepName(name)}: ${labels.join(", ")}`).join(" · ")}`
        : `${missing.length} ${what}`}
    </HeaderNote>
  );
}
