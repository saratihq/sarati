"use client";

import { useRef, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

/** One chip: what it stands for, what it reads, and a shorter label for a phone narrower than 375px. */
export interface Chip<T extends string> {
  value: T;
  label: string;
  short?: string;
}

const CHIP = "px-3 max-[375px]:px-2 h-7 rounded-lg text-xs font-medium cursor-pointer border-none transition-colors whitespace-nowrap";

const chipStyle = (on: boolean) => ({
  background: on ? "var(--orchestr-accent-tint-strong)" : "transparent",
  color: on ? "var(--orchestr-ink)" : "var(--orchestr-ink-muted)",
});

/** The id of the tab `value` names in the {@link ChipGroup} of `idBase`. */
export const chipTabId = (idBase: string, value: string): string => `${idBase}-tab-${value}`;

/** The id of the panel the tab `value` controls in the {@link ChipGroup} of `idBase`. */
export const chipPanelId = (idBase: string, value: string): string => `${idBase}-panel-${value}`;

function ChipLabel<T extends string>({ chip }: { chip: Chip<T> }) {
  if (!chip.short) return chip.label;
  return (
    <>
      <span className="max-[375px]:hidden">{chip.label}</span>
      <span aria-hidden className="hidden max-[375px]:inline">
        {chip.short}
      </span>
    </>
  );
}

const STEP: Record<string, (at: number, count: number) => number> = {
  ArrowRight: (at, count) => (at + 1) % count,
  ArrowLeft: (at, count) => (at - 1 + count) % count,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/** THE chip row: filters a list as pressed buttons (`kind="filter"`), or picks a panel as tabs (`kind="tabs"`) that arrows, Home and End move between. */
export function ChipGroup<T extends string>({
  kind,
  label,
  chips,
  value,
  onChange,
  idBase = "",
  className,
}: {
  kind: "filter" | "tabs";
  /** Names the group for assistive tech. */
  label: string;
  chips: readonly Chip<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Tabs only: what each tab's and panel's id starts with. */
  idBase?: string;
  className?: string;
}) {
  const row = useRef<HTMLDivElement>(null);
  const tabs = kind === "tabs";

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = tabs ? STEP[e.key] : undefined;
    if (!step) return;
    e.preventDefault();
    const next = chips[step(chips.findIndex((chip) => chip.value === value), chips.length)];
    onChange(next.value);
    row.current?.querySelector<HTMLElement>(`#${CSS.escape(chipTabId(idBase, next.value))}`)?.focus();
  };

  return (
    <div
      ref={row}
      role={tabs ? "tablist" : "group"}
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn("flex items-center gap-0.5 p-0.5 rounded-[10px]", className)}
      style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
    >
      {chips.map((chip) => {
        const on = chip.value === value;
        const named = chip.short ? { "aria-label": chip.label } : {};
        const role = tabs
          ? {
              role: "tab",
              id: chipTabId(idBase, chip.value),
              "aria-selected": on,
              "aria-controls": chipPanelId(idBase, chip.value),
              tabIndex: on ? 0 : -1,
            }
          : { "aria-pressed": on };
        return (
          <button key={chip.value} type="button" {...role} {...named} onClick={() => onChange(chip.value)} className={CHIP} style={chipStyle(on)}>
            <ChipLabel chip={chip} />
          </button>
        );
      })}
    </div>
  );
}
