import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import ComposerCanvas from "@/components/ComposerCanvas";
import { windowOf } from "@/lib/windowWidth.testing";

vi.mock("./ComposerBar", () => ({ default: () => <input aria-label="Composer message" /> }));

function Editor({ opened = false, here }: { opened?: boolean; here?: boolean }) {
  const [open, setOpen] = useState(opened);
  return (
    <ComposerCanvas here={here} open={open} onOpenChange={setOpen}>
      <button>Run</button>
    </ComposerCanvas>
  );
}

const panel = () => screen.getByLabelText("Composer");
const canvas = () => screen.getByRole("main");
const field = () => screen.getByLabelText("Composer message");
const opener = () => screen.getByTestId("composer-panel-toggle");
const closer = () => screen.getByTestId("composer-panel-close");

describe("the composer where it and the canvas don't both fit", () => {
  it.each([320, 639, 640, 799])("takes the whole row at %i px, and nothing under it can be reached", (width) => {
    windowOf(width);
    render(<Editor opened />);

    expect(panel()).toHaveStyle({ width: "100%" });
    expect(panel()).toHaveClass("absolute", "z-40");
    expect(canvas()).toHaveAttribute("inert");
    expect(panel()).not.toHaveAttribute("inert");
  });

  it("gives the canvas back when it is closed", async () => {
    windowOf(390);
    render(<Editor opened />);

    await userEvent.click(closer());

    expect(panel()).toHaveStyle({ width: "0px" });
    expect(canvas()).not.toHaveAttribute("inert");
  });
});

describe("the composer beside the canvas", () => {
  it.each([800, 844, 1440])("keeps its 452 px at %i px, and leaves the canvas in reach", (width) => {
    windowOf(width);
    render(<Editor opened />);

    expect(panel()).toHaveStyle({ width: "452px" });
    expect(panel()).not.toHaveClass("absolute");
    expect(canvas()).not.toHaveAttribute("inert");
  });

  it("leaves the canvas the row where there is no composer", () => {
    windowOf(390);
    render(<Editor opened here={false} />);

    expect(panel()).toHaveAttribute("hidden");
    expect(canvas()).not.toHaveAttribute("inert");
  });
});

describe.each([390, 1440])("the composer at %i px", (width) => {
  it("keeps what is typed in it through closing and opening", async () => {
    windowOf(width);
    render(<Editor opened />);
    const typed = field();
    await userEvent.type(typed, "Post new orders");

    await userEvent.click(closer());
    await userEvent.click(opener());

    expect(field()).toBe(typed);
    expect(typed).toHaveValue("Post new orders");
  });

  it("is out of the tab order while closed", async () => {
    windowOf(width);
    render(<Editor />);

    expect(panel()).toHaveAttribute("inert");
    await userEvent.click(opener());
    expect(panel()).not.toHaveAttribute("inert");
  });

  it("takes the focus as it opens and hands it to its button as it closes", async () => {
    windowOf(width);
    render(<Editor />);

    await userEvent.click(opener());
    await waitFor(() => expect(closer().parentElement!.parentElement).toHaveFocus());
    await userEvent.click(closer());
    await waitFor(() => expect(opener()).toHaveFocus());
  });
});

it("keeps the composer as the window turns narrow and wide again under it", async () => {
  const resize = windowOf(1440);
  render(<Editor opened />);
  const typed = field();
  await userEvent.type(typed, "Post new orders");

  resize(390);
  expect(canvas()).toHaveAttribute("inert");
  resize(844);

  expect(canvas()).not.toHaveAttribute("inert");
  expect(panel()).toHaveStyle({ width: "452px" });
  expect(field()).toBe(typed);
  expect(typed).toHaveValue("Post new orders");
});
