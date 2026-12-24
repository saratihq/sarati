import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import TwoFingerCanvas from "@/components/TwoFingerCanvas";

const at = (...points: [number, number][]) => ({ touches: points.map(([clientX, clientY], identifier) => ({ identifier, clientX, clientY })) });
const heard = vi.fn();
const canvas = () => screen.getByTestId("canvas");
const words = () => screen.getByText("Use two fingers to move the canvas").parentElement!;

beforeEach(() => {
  heard.mockClear();
  render(
    <TwoFingerCanvas>
      <div data-testid="canvas" />
    </TwoFingerCanvas>,
  );
  for (const type of ["touchstart", "touchmove", "touchend", "mousedown", "wheel"]) canvas().addEventListener(type, (e) => heard(e.type));
});

describe("TwoFingerCanvas", () => {
  it("keeps one finger from the canvas, and hands it two", () => {
    fireEvent.touchStart(canvas(), at([50, 50]));
    expect(heard).not.toHaveBeenCalled();

    fireEvent.touchStart(canvas(), at([50, 50], [90, 50]));
    expect(heard).toHaveBeenCalledExactlyOnceWith("touchstart");
  });

  it("leaves a mouse and a trackpad to the canvas, on a screen that has touch too", () => {
    fireEvent.touchStart(canvas(), at([50, 50]));
    fireEvent.touchEnd(canvas(), at());
    heard.mockClear();
    fireEvent.mouseDown(canvas(), { button: 0 });
    fireEvent.wheel(canvas(), { deltaY: 10 });

    expect(heard.mock.calls).toEqual([["mousedown"], ["wheel"]]);
    expect(words()).toHaveClass("opacity-0");
  });

  it("carries the class that lets the page scroll under one finger", () => {
    expect(screen.getByTestId("two-finger-canvas")).toHaveClass("two-finger-canvas");
  });

  it("says that two fingers move it once one drags, until the finger lifts", () => {
    fireEvent.touchStart(canvas(), at([50, 50]));
    fireEvent.touchMove(canvas(), at([50, 56]));
    expect(words()).toHaveClass("opacity-0");

    fireEvent.touchMove(canvas(), at([50, 70]));
    expect(words()).toHaveClass("opacity-100", "pointer-events-none");

    fireEvent.touchEnd(canvas(), at());
    expect(words()).toHaveClass("opacity-0");
  });

  it("stops saying it when the second finger lands, or the browser takes the drag over", () => {
    const drag = () => {
      fireEvent.touchStart(canvas(), at([50, 50]));
      fireEvent.touchMove(canvas(), at([50, 90]));
      expect(words()).toHaveClass("opacity-100");
    };
    drag();
    fireEvent.touchStart(canvas(), at([50, 90], [90, 90]));
    expect(words()).toHaveClass("opacity-0");
    fireEvent.touchMove(canvas(), at([50, 150], [90, 150]));
    expect(words()).toHaveClass("opacity-0");

    drag();
    fireEvent.touchCancel(canvas(), at());
    expect(words()).toHaveClass("opacity-0");
  });
});
