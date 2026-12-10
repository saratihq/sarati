import { screen } from "@testing-library/react";

/** The rendered "By continuing…" line SignInTerms draws, or null when it draws none. */
export const termsLine = () =>
  screen.queryByText((_, el) => el?.tagName === "P" && /^By continuing/.test(el.textContent ?? ""));

/** An element's text as a sighted reader sees it, without its screen-reader-only parts. */
export function visibleText(el: HTMLElement | null): string | undefined {
  const copy = el?.cloneNode(true) as HTMLElement | undefined;
  copy?.querySelectorAll(".sr-only").forEach((hidden) => hidden.remove());
  return copy?.textContent ?? undefined;
}
