import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type * as api from "@/api/client";
import PreferencesSettingsPage from "@/components/PreferencesSettingsPage";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getFailureEmails: vi.fn(() => Promise.resolve({ on: true, unavailable: null })),
}));

it("Preferences holds the emails about failed workflows, at the spot the Runs page links to", async () => {
  render(<PreferencesSettingsPage />);
  const control = await screen.findByRole("switch", { name: "When a workflow fails" });
  expect(control.closest("#email")).not.toBeNull();
});
