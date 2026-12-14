"use client";

import type { ReactNode } from "react";

/** A Settings row's icon, label and the line under it — an alert in the danger color when `failed` — with its action beside, or under it on a phone. */
export function SettingsRowHeader({
  icon,
  label,
  detail,
  failed,
  danger,
  children,
}: {
  icon: ReactNode;
  label: ReactNode;
  detail: ReactNode;
  failed?: boolean;
  danger?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
      <div
        className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0 max-[560px]:hidden"
        style={
          danger
            ? { background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }
            : { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }
        }
      >
        {icon}
      </div>
      <div className="flex-[1_1_200px] min-w-0">
        <p className="text-sm font-medium truncate m-0" style={{ color: "var(--orchestr-ink)" }}>
          {label}
        </p>
        <p
          role={failed ? "alert" : undefined}
          className="text-xs mt-0.5 m-0"
          style={{ color: failed ? "var(--orchestr-danger)" : "var(--orchestr-ink-subtle)" }}
        >
          {detail}
        </p>
      </div>
      {children}
    </div>
  );
}
