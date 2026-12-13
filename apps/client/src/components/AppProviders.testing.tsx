import type { ReactElement } from "react";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { AppProviders } from "./AppProviders";

/** Renders `ui` inside the app's root providers, as every page is; jsdom has no `matchMedia` for the theme to read. */
export function renderInApp(ui: ReactElement) {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
  return render(<AppProviders>{ui}</AppProviders>);
}
