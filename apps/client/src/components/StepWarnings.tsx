"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { formatCount } from "@/lib/format";
import { shortStepName } from "@/lib/stepName";
import { inShort, warnedIn } from "@/lib/stepWarnings";
import { useStepWarnings } from "@/store/useStepWarnings";
import { useWorkflow } from "@/store/useWorkflow";
import HeaderNote from "./HeaderNote";

const NAMED = 2;
const MOST_ON_HOVER = 5;

/** How many warnings a save would give and at which steps, or nothing. It opens the first of them. */
export function WarningsInHeader({ onOpen }: { onOpen: (nodeId: string) => void }) {
  const doc = useWorkflow((s) => s.workflowJson);
  const warnings = useStepWarnings((s) => s.warnings);
  const { steps, count, said } = useMemo(() => warnedIn(doc, warnings), [doc, warnings]);
  if (steps.length === 0) return null;
  const many = `${formatCount(count)} ${count === 1 ? "warning" : "warnings"}`;
  const more = count - Math.min(said.length, MOST_ON_HOVER);
  return (
    <HeaderNote
      onClick={() => onOpen(steps[0].id)}
      title={[...said.slice(0, MOST_ON_HOVER), ...(more > 0 ? [`And ${formatCount(more)} more.`] : [])].join("\n")}
    >
      {steps.length > NAMED ? many : `${many}: ${steps.map(({ name }) => shortStepName(name)).join(", ")}`}
    </HeaderNote>
  );
}

/** The label under a step's card; a press goes to the card, which opens the step. */
export function WarningLabel({ nodeId }: { nodeId: string }) {
  const warnings = useStepWarnings((s) => s.byStep.get(nodeId));
  if (!warnings) return null;
  return (
    <span
      className="self-start max-w-full truncate text-[10.5px] rounded-full px-2 py-0.5 cursor-pointer"
      style={{
        border: "1px solid var(--orchestr-warning)",
        color: "var(--orchestr-warning)",
        background: "var(--orchestr-surface-card)",
      }}
      title={warnings.map(({ message }) => message).join("\n")}
      data-testid="node-warning"
    >
      {inShort(warnings)}
    </span>
  );
}

const TYPED_IN = 'textarea, input:not([type="checkbox"]), [contenteditable="true"]';

/** What a save would warn of at this step, above its fields: while one of them is typed in it stays as it is, so that the field doesn't move. */
export function WarningsOfStep({ nodeId }: { nodeId: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [warnings, setWarnings] = useState(() => useStepWarnings.getState().byStep.get(nodeId));

  useEffect(() => {
    const fields = box.current!.parentElement!;
    let isLeft = false;
    let isPressed = false;
    const isTypedIn = () => !isLeft && fields.contains(document.activeElement) && document.activeElement!.matches(TYPED_IN);
    const show = () => {
      if (isPressed || isTypedIn()) return;
      isLeft = false;
      setWarnings(useStepWarnings.getState().byStep.get(nodeId));
    };
    const leave = () => {
      isLeft = true;
      show();
    };
    // What is pressed as a field is left stays under the pointer until its click has come.
    const press = () => {
      isPressed = true;
    };
    const release = () =>
      setTimeout(() => {
        isPressed = false;
        show();
      });
    const stop = useStepWarnings.subscribe(show);
    fields.addEventListener("focusout", leave);
    window.addEventListener("pointerdown", press, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    return () => {
      stop();
      fields.removeEventListener("focusout", leave);
      window.removeEventListener("pointerdown", press, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
    };
  }, [nodeId]);

  return (
    <div ref={box} className="empty:hidden pb-2">
      {warnings && (
        <ul
          aria-label="Warnings"
          className="m-0 p-0 list-none space-y-1.5 text-[11px] leading-relaxed break-words"
          style={{ color: "var(--orchestr-warning)" }}
        >
          {warnings.map(({ message }, i) => (
            <li key={i}>{message}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
