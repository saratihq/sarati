"use client";

import { STEP_NAME, type MissingField } from "@/lib/workflow-validation";

const NAMED = 2;
const NAME_CHARS = 20;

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

/** Cut before the fields are, so a long step name never hides what is missing. */
function cut(name: string): string {
  const chars = [...name];
  return chars.length > NAME_CHARS ? `${chars.slice(0, NAME_CHARS - 1).join("").trimEnd()}…` : name;
}

/** The fields a save still waits for, on one line: by name while they are few, else how many. It opens the first step with one. */
export default function MissingFields({ missing, onOpen }: { missing: MissingField[]; onOpen: (nodeId: string) => void }) {
  const steps = byStep(missing);
  const named = missing.length <= NAMED;
  const what = missing.some(({ field }) => field === STEP_NAME) ? "fields to fix" : "required fields missing";
  const whole = steps.map(({ name, labels }) => `${name}: ${labels.join(", ")}`);
  return (
    <button
      type="button"
      onClick={() => onOpen(missing[0].nodeId)}
      title={["Fill in to save:", ...whole].join("\n")}
      aria-label={named ? `Fill in to save: ${whole.join(" · ")}` : undefined}
      className="h-8 min-w-0 flex-1 basis-[120px] sm:flex-none sm:max-w-[200px] xl:max-w-[360px] truncate p-0 border-none bg-transparent cursor-pointer text-[11px] text-left underline underline-offset-2"
      style={{ color: "var(--orchestr-warning)" }}
    >
      {named
        ? steps.map(({ name, labels }) => `${cut(name)}: ${labels.join(", ")}`).join(" · ")
        : `${missing.length} ${what}`}
    </button>
  );
}
