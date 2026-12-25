"use client";

import { useId, useRef, type MouseEvent, type ReactNode } from "react";
import { Check } from "lucide-react";

const MUTED = { color: "var(--orchestr-ink-muted)" };
const INK = { color: "var(--orchestr-ink)" };

/** One choice as a card that is chosen anywhere on it: a radio of the group `name`, or a checkbox of its own. */
export function ChoiceCard({
  type,
  name,
  value,
  checked,
  title,
  held,
  onChange,
  children,
  extra,
}: {
  type: "radio" | "checkbox";
  name: string;
  value: string;
  checked: boolean;
  title: string;
  held: boolean;
  onChange: () => void;
  children: ReactNode;
  extra?: ReactNode;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [titled, described, more] = [`${id}-title`, `${id}-description`, `${id}-more`];
  // The whole card chooses, as its label does; a control inside it, like Retry, keeps its own click.
  const chooseFromCard = (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest("button, a, input, label")) return;
    input.current?.focus();
    input.current?.click();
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
              ref={input}
              type={type}
              name={name}
              value={value}
              checked={checked}
              disabled={held}
              aria-labelledby={titled}
              aria-describedby={extra ? `${described} ${more}` : described}
              onChange={onChange}
              className={`peer appearance-none m-0 w-[15px] h-[15px] ${type === "radio" ? "rounded-full" : "rounded-[4px]"} border-[1.5px] border-[var(--orchestr-ink-subtle)] checked:border-[var(--orchestr-ink)] checked:bg-[var(--orchestr-ink)] cursor-[inherit]`}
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
