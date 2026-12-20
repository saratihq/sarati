import type { ReactNode } from "react";
import { CircleCheck } from "lucide-react";
import { cn } from "@/lib/utils";

/** THE frame around a secret shown once, like a new API key: a success border and mark, and a headline in ink saying to copy it now. */
export function ShownOnceFrame({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={cn("rounded-lg p-3 sm:p-4", className)}
      style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-success)" }}
    >
      <p className="flex items-start gap-1.5 text-xs font-medium m-0 mb-2" style={{ color: "var(--orchestr-ink)" }}>
        <CircleCheck size={13} aria-hidden className="shrink-0 mt-[1.5px]" style={{ color: "var(--orchestr-success)" }} />
        <span>Copy your new key now — you won&rsquo;t be able to see it again.</span>
      </p>
      {children}
    </div>
  );
}
