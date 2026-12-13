import { act } from "@testing-library/react";
import { expect } from "vitest";

/** Drops focus from a control just disabled to the page, as Chromium does; jsdom keeps it on the control. */
export function blurAsDisabled(control: HTMLButtonElement) {
  act(() => {
    control.disabled = false;
    control.blur();
    control.disabled = true;
  });
  expect(document.activeElement).toBe(document.body);
}
