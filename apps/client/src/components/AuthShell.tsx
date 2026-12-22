"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { BookOpen } from "lucide-react";
import { DOCS_URL, HEADER_PILL } from "@/components/HeaderLinks";
import { SaratiSquircle } from "@/components/SaratiLogo";
import { useDocumentTitle } from "@/lib/useDocumentTitle";

/** The sign-in screens' card, centred on the page under a Docs link, naming the tab `title`. */
export function AuthShell({ title, children }: { title: string; children: ReactNode }) {
  useDocumentTitle(title);
  return (
    <div className="min-h-screen flex flex-col" style={{ background: "var(--orchestr-surface)" }}>
      <div className="flex-1 flex items-center justify-center px-4 pb-15">
        <div
          className="w-full max-w-[400px] rounded-lg p-6 sm:p-8"
          style={{ background: "var(--orchestr-surface-raised)", border: "1px solid var(--orchestr-line)" }}
        >
          {children}
        </div>
      </div>
      {/* Last in the tab order so the screen's primary action comes first; drawn first, at the top. */}
      <div className="order-first h-15 px-4 flex items-center justify-end">
        <a href={DOCS_URL} target="_blank" rel="noreferrer noopener" className={HEADER_PILL}>
          <BookOpen size={13} aria-hidden />
          Docs
          <span className="sr-only">, opens in a new tab</span>
        </a>
      </div>
    </div>
  );
}

/** The mark, a heading and its one-line subtitle; with `focus`, the heading takes focus whenever its title changes, or only as it appears with `once`. */
export function AuthHeading({ title, subtitle, focus = false }: { title: string; subtitle: ReactNode; focus?: boolean | "once" }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const occasion = focus === "once" ? null : title;
  useLayoutEffect(() => {
    if (focus) heading.current?.focus();
  }, [focus, occasion]);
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
