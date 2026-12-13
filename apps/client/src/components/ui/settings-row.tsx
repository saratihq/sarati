"use client";

import type { ReactNode } from "react";

/** A Settings row's icon, label and the line under it — an alert in the danger color when `failed` — with its action beside. */
export function SettingsRowHeader({
  icon,
  label,
  detail,
  failed,
  children,
}: {
  icon: ReactNode;
  label: string;
  detail: string;
  failed?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-4">
      <div
        className="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
        style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
      >
        {icon}
      </div>
      <div className="flex-1 min-w-0">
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
