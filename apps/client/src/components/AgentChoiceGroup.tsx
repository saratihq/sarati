"use client";

import { useId, useRef, type MouseEvent, type ReactNode } from "react";
import { Check } from "lucide-react";
import { CHOICE_TITLE, type AgentChoice } from "@/lib/mcpConnect";

const MUTED = { color: "var(--orchestr-ink-muted)" };
const INK = { color: "var(--orchestr-ink)" };

function ChoiceCard({
  name,
  value,
  choice,
  title,
  held,
  onChoose,
  children,
  extra,
}: {
  name: string;
  value: AgentChoice;
  choice: AgentChoice;
  title: string;
  held: boolean;
  onChoose: (choice: AgentChoice) => void;
  children: ReactNode;
  extra?: ReactNode;
}) {
  const checked = value === choice;
  const id = useId();
  const radio = useRef<HTMLInputElement>(null);
  const [titled, described, more] = [`${id}-title`, `${id}-description`, `${id}-more`];
  // The whole card chooses, as its label does; a control inside it, like Retry, keeps its own click.
  const chooseFromCard = (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest("button, a, input, label")) return;
    radio.current?.focus();
    radio.current?.click();
  };
  return (
    <div
      className={`rounded-xl p-2.5 ${held ? "cursor-not-allowed" : "cursor-pointer"} ${held && !checked ? "opacity-60" : ""}`}
      style={{
        background: checked ? "var(--orchestr-accent-tint)" : "transparent",
        border: `1px solid ${checked ? "var(--orchestr-line-strong)" : "var(--orchestr-line)"}`,
      }}
      onClick={chooseFromCard}
    >
      <label className="block cursor-[inherit]">
        <span className="flex items-center gap-2">
          <span className="relative flex shrink-0">
            <input
              ref={radio}
              type="radio"
              name={name}
              value={value}
              checked={checked}
              disabled={held}
              aria-labelledby={titled}
              aria-describedby={extra ? `${described} ${more}` : described}
              onChange={() => onChoose(value)}
              className="peer appearance-none m-0 w-[15px] h-[15px] rounded-full border-[1.5px] border-[var(--orchestr-ink-subtle)] checked:border-[var(--orchestr-ink)] checked:bg-[var(--orchestr-ink)] cursor-[inherit]"
            />
            <Check
              size={10}
              strokeWidth={3}
              aria-hidden
              className="absolute inset-0 m-auto hidden peer-checked:block pointer-events-none"
              style={{ color: "var(--orchestr-surface)" }}
            />
          </span>
          <span id={titled} className="text-xs leading-4 font-semibold" style={INK}>
            {title}
          </span>
        </span>
        <span id={described} className="block mt-1.5 pl-[23px] text-[11px] leading-4" style={MUTED}>
          {children}
        </span>
      </label>
      {extra && (
        <div id={more} className="mt-1.5 pl-[23px]">
          {extra}
        </div>
      )}
    </div>
  );
}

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
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="grid gap-1.5">
      <ChoiceCard name={name} value="build" choice={choice} title={CHOICE_TITLE.build} held={held} onChoose={onChoose}>
        Read, create and edit workflows, and test them with dry runs. Reads in a dry run are real.
      </ChoiceCard>
      <ChoiceCard name={name} value="invoke" choice={choice} title={CHOICE_TITLE.invoke} held={held} onChoose={onChoose} extra={invokeExtra}>
        Workflows you publish that start with the “Called by another workflow” trigger and have a description become its tools. Each call runs the live workflow for real. It can’t read or edit anything.
      </ChoiceCard>
    </div>
  );
}
