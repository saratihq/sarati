import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderInApp } from "./AppProviders.testing";

describe("AppProviders", () => {
  it("guards a held Enter from the first keystroke, before any dialog has opened: a repeat presses nothing focus moved to", () => {
    renderInApp(
      <>
        <button type="button">Dismiss</button>
        <button type="button">Delete account</button>
      </>,
    );

    fireEvent.keyDown(screen.getByRole("button", { name: "Dismiss" }), { key: "Enter", code: "Enter" });
    expect(fireEvent.keyDown(screen.getByRole("button", { name: "Delete account" }), { key: "Enter", code: "Enter", repeat: true })).toBe(false);
  });
});
