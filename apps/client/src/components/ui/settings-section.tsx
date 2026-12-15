"use client";

import { useId, useRef, type HTMLAttributes, type ReactNode, type Ref } from "react";
import { FOCUS_ROWS, useKeepFocus } from "@/lib/useKeepFocus";

const CARD = { background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" } as const;
const DANGER_CARD = { ...CARD, border: "1px solid var(--orchestr-danger)" } as const;

/** A Settings page's title, the one line under it, and what sits beside it. */
export function SettingsPageHead({
  title,
  description,
  lead,
  aside,
}: {
  title: ReactNode;
  description: ReactNode;
  lead?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="mb-8 flex flex-wrap items-center gap-4">
      {lead}
      <div className="flex-[1_1_200px] min-w-0">
        <h2 className="text-[15px] leading-[22px] font-semibold m-0 break-words" style={{ color: "var(--orchestr-ink)" }}>
          {title}
        </h2>
        <p className="text-[13px] mt-1 mb-0" style={{ color: "var(--orchestr-ink-muted)" }}>
          {description}
        </p>
      </div>
      {aside}
    </div>
  );
}

/** One titled section of a Settings page, reachable at `#id`; a danger section sits apart, in the danger colour. Focus on a control that goes stays in it. */
export function SettingsSection({
  id,
  title,
  description,
  action,
  danger,
  className,
  children,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  danger?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  const section = useRef<HTMLElement>(null);
  useKeepFocus(section);
  return (
    <section ref={section} id={id} aria-labelledby={headingId} className={`${danger ? "mt-16 " : ""}mb-10 scroll-mt-7 ${className ?? ""}`}>
      <div className="flex items-center justify-between gap-3 mb-4 min-h-8">
        <h3
          id={headingId}
          className="text-xs font-semibold uppercase tracking-wider m-0"
          style={{ color: danger ? "var(--orchestr-danger)" : "var(--orchestr-ink-muted)" }}
        >
          {title}
        </h3>
        {action}
      </div>
      {description && (
        <p className="text-xs leading-relaxed -mt-2 mb-4" style={{ color: "var(--orchestr-ink-muted)" }}>
          {description}
        </p>
      )}
      {children}
    </section>
  );
}

/** Rows in one bordered card, a line between each; `as="ul"` for a list of like things. Focus on a control that goes with its row moves to the row now in its place. */
export function SettingsList({
  danger,
  as: Tag = "div",
  className,
  children,
  ...rest
}: { danger?: boolean; as?: "div" | "ul" } & HTMLAttributes<HTMLElement>) {
  return (
    <Tag
      {...{ [FOCUS_ROWS]: "" }}
      className={`rounded-lg m-0 p-0 list-none [&>*+*]:border-t [&>*+*]:border-[var(--orchestr-line)] ${className ?? ""}`}
      style={danger ? DANGER_CARD : CARD}
      {...rest}
    >
      {children}
    </Tag>
  );
}

/** One row's padding inside a {@link SettingsList}. */
export const ROW_PADDING = "px-5 py-4 max-[560px]:px-4";

/** A bordered card holding one thing. */
export function SettingsCard({
  danger,
  className,
  ref,
  children,
}: {
  danger?: boolean;
  className?: string;
  ref?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  return (
    <div ref={ref} className={`rounded-lg p-5 max-[560px]:p-4 ${className ?? ""}`} style={danger ? DANGER_CARD : CARD}>
      {children}
    </div>
  );
}

const PLACEHOLDER = { background: "var(--orchestr-accent-tint)" } as const;

/** One placeholder row, its lines widening with `index`; announced as `label` when it stands alone. */
export function SettingsSkeletonRow({ label, index = 0 }: { label?: string; index?: number }) {
  return (
    <div role={label ? "status" : undefined} aria-label={label} className={`${ROW_PADDING} flex items-center gap-4`}>
      <div className="w-10 h-10 rounded-lg shrink-0 animate-pulse max-[560px]:hidden" style={PLACEHOLDER} />
      <div className="flex-1 flex flex-col gap-2">
        <div className="h-3 rounded animate-pulse" style={{ ...PLACEHOLDER, width: 96 + index * 24 }} />
        <div className="h-2.5 rounded animate-pulse" style={{ ...PLACEHOLDER, width: 180 + index * 20, maxWidth: "100%" }} />
      </div>
    </div>
  );
}

/** `rows` placeholder rows standing in for a list still loading, announced as `label`. */
export function SettingsSkeleton({ label, rows = 2 }: { label: string; rows?: number }) {
  return (
    <SettingsList role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <SettingsSkeletonRow key={i} index={i} />
      ))}
    </SettingsList>
  );
}

/** The one text-input look in Settings: the sign-in forms'. */
export const SETTINGS_INPUT =
  "w-full min-w-0 rounded-lg px-3 py-2 text-sm outline-none border bg-[var(--orchestr-accent-tint)] border-[var(--orchestr-line)] text-[var(--orchestr-ink)] placeholder:text-[var(--orchestr-ink-subtle)] focus:border-[var(--orchestr-line-strong)] focus:ring-2 focus:ring-[var(--orchestr-accent-tint-strong)] disabled:opacity-60";

/** A Settings select, sized to its options. */
export const SETTINGS_SELECT =
  "rounded-lg px-2 py-2 text-xs outline-none border cursor-pointer bg-[var(--orchestr-accent-tint)] border-[var(--orchestr-line)] text-[var(--orchestr-ink)] focus:border-[var(--orchestr-line-strong)] focus:ring-2 focus:ring-[var(--orchestr-accent-tint-strong)] disabled:opacity-60";
