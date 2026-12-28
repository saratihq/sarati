import { useRef } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlaceHeld } from "@/lib/usePlaceHeld";

function Window() {
  const box = useRef<HTMLDivElement>(null);
  usePlaceHeld(box);
  return <div ref={box} data-testid="window" />;
}
const cover = () => document.querySelector<HTMLElement>("[data-place-held]");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("covers just the window's place for a moment after it closed, and nothing while it is open", () => {
  const { unmount } = render(<Window />);
  screen.getByTestId("window").getBoundingClientRect = () => new DOMRect(20, 30, 340, 180);
  expect(cover()).toBeNull();

  unmount();
  expect(cover()!.style).toMatchObject({ position: "fixed", left: "20px", top: "30px", width: "340px", height: "180px" });
  vi.advanceTimersByTime(299);
  expect(cover()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(cover()).toBeNull();
});
