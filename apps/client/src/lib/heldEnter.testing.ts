import { fireEvent } from "@testing-library/react";

/** A held Enter's auto-repeats as a browser sends them: `repeat` keydowns, each pressing the focused button unless prevented. */
export function holdEnter(repeats: number) {
  for (let i = 0; i < repeats; i += 1) {
    const at = document.activeElement ?? document.body;
    if (fireEvent.keyDown(at, { key: "Enter", code: "Enter", repeat: true }) && at instanceof HTMLButtonElement) fireEvent.click(at);
  }
}
