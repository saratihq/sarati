import type { ReactNode } from "react";

/** Why a dialog's action can't be done now, said as it appears and kept above the dialog's buttons; a long one scrolls. */
export function RefusalNote({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="mt-3 rounded-lg px-3 py-2.5 text-xs leading-relaxed max-h-[30vh] overflow-y-auto shrink-0 break-words"
      style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
    >
      {children}
    </div>
  );
}
