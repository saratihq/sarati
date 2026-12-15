"use client";

import type { ReactNode, Ref } from "react";
import { Button } from "@/components/ui/button";
import { ROW_PADDING } from "@/components/ui/settings-section";

/** The line under a Settings row's label: an alert in the danger color when `failed`, quiet while `retrying`, so each new failure is announced again. */
export function SettingsRowLine({
  failed,
  retrying,
  className,
  children,
}: {
  failed?: boolean;
  retrying?: boolean;
  className: string;
  children: ReactNode;
}) {
  const alerting = Boolean(failed) && !retrying;
  return (
    <p
      key={alerting ? "alert" : "line"}
      role={alerting ? "alert" : undefined}
      className={className}
      style={{ color: failed ? "var(--orchestr-danger)" : "var(--orchestr-ink-subtle)" }}
    >
      {children}
    </p>
  );
}

/** A Settings row's icon, label and the line under it — see {@link SettingsRowLine} — with its action beside, or under it on a phone. */
export function SettingsRowHeader({
  icon,
  label,
  detail,
  failed,
  retrying,
  danger,
  children,
}: {
  icon: ReactNode;
  label: ReactNode;
  detail: ReactNode;
  failed?: boolean;
  retrying?: boolean;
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
        <SettingsRowLine failed={failed} retrying={retrying} className="text-xs mt-0.5 m-0">
          {detail}
        </SettingsRowLine>
      </div>
      {children}
    </div>
  );
}

/** A Settings row whose content couldn't load: `detail` as its alert, and a Retry that stays in place, reading "Retrying…", while it runs. */
export function SettingsFailedRow({
  ref,
  icon,
  label,
  detail,
  retrying,
  onRetry,
}: {
  ref?: Ref<HTMLDivElement>;
  icon: ReactNode;
  label: ReactNode;
  detail: ReactNode;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div ref={ref} className={ROW_PADDING}>
      <SettingsRowHeader icon={icon} label={label} detail={detail} failed retrying={retrying}>
        <Button variant="secondary" size="sm" pending={retrying} onClick={onRetry}>
          {retrying ? "Retrying…" : "Retry"}
        </Button>
      </SettingsRowHeader>
    </div>
  );
}
