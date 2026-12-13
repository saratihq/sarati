"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { SaratiSquircle } from "@/components/SaratiLogo";
import { useDocumentTitle } from "@/lib/useDocumentTitle";

/** The sign-in screens' card, centred on the page, naming the tab `title`. */
export function AuthShell({ title, children }: { title: string; children: ReactNode }) {
  useDocumentTitle(title);
  return (
    <div className="min-h-screen flex items-center justify-center px-4" style={{ background: "var(--orchestr-surface)" }}>
      <div
        className="w-full max-w-[400px] rounded-lg p-6 sm:p-8"
        style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-line)" }}
      >
        {children}
      </div>
    </div>
  );
}

/** The mark, a heading and its one-line subtitle; with `focus`, the heading takes focus whenever its title changes. */
export function AuthHeading({ title, subtitle, focus = false }: { title: string; subtitle: ReactNode; focus?: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) heading.current?.focus();
  }, [focus, title]);
  return (
    <div className="mb-8 text-center">
      <div className="flex items-center justify-center mb-4">
        <SaratiSquircle size={48} />
      </div>
      <h1
        ref={heading}
        tabIndex={focus ? -1 : undefined}
        className="text-xl font-semibold mb-1"
        style={{ color: "var(--orchestr-ink)", outline: "none" }}
      >
        {title}
      </h1>
      <p className="text-sm m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
        {subtitle}
      </p>
    </div>
  );
}
