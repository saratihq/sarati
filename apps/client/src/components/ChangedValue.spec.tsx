import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import ChangedValue from "@/components/ChangedValue";

describe("ChangedValue", () => {
  it("marks a line break by name, for a screen reader too", () => {
    render(<ChangedValue before="a b" after={"a\nb"} side="after" />);
    expect(screen.getByRole("img", { name: "line break" })).toHaveTextContent("↵");
  });

  it("opens a long text at its change, and shows all of it on request", async () => {
    const start = "lorem ipsum ".repeat(40);
    const { container } = render(<ChangedValue before={`${start}ten`} after={`${start}six`} side="after" />);
    expect(screen.getByText("six")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(start.trim());

    await userEvent.click(screen.getByRole("button", { name: "show full" }));
    expect(container).toHaveTextContent(`${start}six`);
    await userEvent.click(screen.getByRole("button", { name: "show less" }));
    expect(container).not.toHaveTextContent(start.trim());
  });
});
