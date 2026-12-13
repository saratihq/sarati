import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepInView } from "@/lib/keepInView";

const scrolled = vi.fn();
let observing = false;
let resized: () => void = () => undefined;
const stops: Array<() => void> = [];

const keep = (id: string) => {
  const stop = keepInView(id);
  stops.push(stop);
  return stop;
};
const grow = () => observing && resized();

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {
        observing = true;
      }
      disconnect() {
        observing = false;
      }
    },
  );
  const section = document.createElement("section");
  section.id = "sessions";
  section.scrollIntoView = scrolled;
  document.body.append(section);
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  document.getElementById("sessions")?.remove();
});

describe("keepInView", () => {
  it("brings the section to the top at once, and again each time the page around it grows", () => {
    keep("sessions");
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled).toHaveBeenCalledWith({ block: "start" });

    grow();
    grow();
    expect(scrolled).toHaveBeenCalledTimes(3);
  });

  it.each(["wheel", "touchstart", "keydown", "pointerdown"])("lets go once the person acts (%s), never pulling the page back after", (act) => {
    keep("sessions");
    window.dispatchEvent(new Event(act));

    grow();
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it("lets go when stopped", () => {
    keep("sessions")();

    grow();
    expect(scrolled).toHaveBeenCalledTimes(1);
  });
});
