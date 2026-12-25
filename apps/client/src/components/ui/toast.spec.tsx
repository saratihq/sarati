import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { Toaster } from "@/components/ui/toast";
import { warnSaved } from "@/lib/save-warnings";
import { useToasts } from "@/lib/toast";

const warned = (...messages: string[]) =>
  act(() => void warnSaved("v2 is live, with a warning", messages.map((message) => ({ code: "x", message }))));

describe("a warning of several things", () => {
  beforeEach(() => {
    useToasts.setState({ toasts: [] });
    render(<Toaster />);
  });

  it("shows the first and how many more, and all of them on a click", async () => {
    warned("One fails.", "Two fails.", "Three waits.");
    const toast = screen.getByRole("status");
    expect(within(toast).getByText("One fails. (+2 more)")).toBeInTheDocument();
    expect(within(toast).queryByRole("list")).toBeNull();

    await userEvent.click(within(toast).getByRole("button", { name: "Show all", expanded: false }));
    expect(within(toast).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["One fails.", "Two fails.", "Three waits."]);
    expect(within(toast).queryByText(/more\)/)).toBeNull();

    await userEvent.click(within(toast).getByRole("button", { name: "Show less", expanded: true }));
    expect(within(toast).getByText("One fails. (+2 more)")).toBeInTheDocument();
  });

  it("opens each by itself, from the keyboard too, and keeps the focus on its button", async () => {
    warned("One fails.", "Two fails.");
    warned("Three fails.", "Four fails.");
    const [first, second] = screen.getAllByRole("button", { name: "Show all" });
    first!.focus();
    await userEvent.keyboard("{Enter}");
    expect(first).toHaveFocus();
    expect(first).toHaveTextContent("Show less");
    expect(second).toHaveTextContent("Show all");
    expect(screen.getAllByRole("list")).toHaveLength(1);
  });

  it("has nothing to open for a single one", () => {
    warned("One fails.");
    expect(screen.getByText("One fails.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });
});
