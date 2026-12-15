"use client";

import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";

/** THE chrome for full pages: sticky bar, one back affordance, the page title, then the page's own controls. */
export function PageHeader({
  title,
  backLabel,
  onBack,
  children,
}: {
  title: string;
  /** Where Back goes, in words — "Back", "Settings", … */
  backLabel: string;
  onBack: () => void;
  /** The page's own controls, after the title. */
  children?: ReactNode;
}) {
  return (
    <header
      data-page-header
      className="h-[var(--orchestr-page-header-height)] px-8 flex items-center gap-3 sticky top-0 z-50"
      style={{
        borderBottom: "1px solid var(--orchestr-line)",
        background: "var(--orchestr-surface-overlay)",
        backdropFilter: "blur(12px)",
      }}
    >
      <button
        onClick={onBack}
        className="flex items-center gap-2 bg-transparent border-none cursor-pointer text-xs whitespace-nowrap shrink-0"
        style={{ color: "var(--orchestr-ink-muted)" }}
        onMouseEnter={(e) => (e.currentTarget.style.color = "var(--orchestr-ink)")}
        onMouseLeave={(e) => (e.currentTarget.style.color = "var(--orchestr-ink-muted)")}
      >
        <ArrowLeft size={14} />
        {backLabel}
      </button>
      <div className="w-px h-4 shrink-0" style={{ background: "var(--orchestr-line)" }} />
      <h1 className="text-sm font-semibold text-[var(--orchestr-ink)] m-0 min-w-0 truncate">{title}</h1>
      {children && <div className="flex-auto min-w-0 flex items-center gap-2 overflow-x-auto p-1 -m-1">{children}</div>}
    </header>
  );
}
