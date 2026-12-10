import type { ReactNode } from "react";
import type * as api from "@/api/client";

function LegalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="underline underline-offset-2 text-[var(--orchestr-ink-muted)] hover:text-[var(--orchestr-ink)]"
    >
      {children}
      <span className="sr-only">, opens in a new tab</span>
    </a>
  );
}

/** The line under a sign-in screen's primary action linking the instance's terms and privacy policy; nothing when it links neither. */
export function SignInTerms({ status }: { status: Pick<api.LocalAuthStatus, "terms_url" | "privacy_policy_url"> | null }) {
  const terms = status?.terms_url;
  const privacy = status?.privacy_policy_url;
  if (!terms && !privacy) return null;
  return (
    <p className="text-center text-[11px] mt-3 m-0 leading-relaxed" style={{ color: "var(--orchestr-ink-subtle)" }}>
      By continuing, you agree to the{" "}
      {terms && <LegalLink href={terms}>Terms of use</LegalLink>}
      {terms && privacy && " and the "}
      {privacy && <LegalLink href={privacy}>Privacy policy</LegalLink>}.
    </p>
  );
}
