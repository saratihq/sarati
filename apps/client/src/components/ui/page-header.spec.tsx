import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PageHeader } from "@/components/ui/page-header";

describe("PageHeader", () => {
  it("is drawn at the height the page keeps clear of it, and marks itself for that", () => {
    render(<PageHeader title="Settings" backLabel="Back" onBack={vi.fn()} />);
    const header = screen.getByRole("banner");

    expect(header).toHaveAttribute("data-page-header");
    expect(header).toHaveClass("sticky", "top-0", "h-[var(--orchestr-page-header-height)]");
  });

  it("keeps the page's own controls in the bar, after the title", () => {
    render(
      <PageHeader title="Compare versions" backLabel="Back to workflow" onBack={vi.fn()}>
        <button type="button">Pick</button>
      </PageHeader>,
    );
    const header = screen.getByRole("banner");
    const pick = within(header).getByRole("button", { name: "Pick" });

    expect(within(header).getByRole("heading", { name: "Compare versions" }).compareDocumentPosition(pick)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("scrolls the page's own controls with room inside for their focus ring, 2px out and 2px wide, taking no more of the bar", () => {
    render(
      <PageHeader title="Compare versions" backLabel="Back to workflow" onBack={vi.fn()}>
        <button type="button">Pick</button>
      </PageHeader>,
    );
    const controls = screen.getByRole("button", { name: "Pick" }).parentElement!;

    expect(controls).toHaveClass("overflow-x-auto", "p-1", "-m-1");
  });

  it("shares a narrow bar between the title, which truncates, and its controls, sized by what they hold rather than squeezed out of view", () => {
    render(
      <PageHeader title="Compare versions" backLabel="Back to workflow" onBack={vi.fn()}>
        <button type="button">Pick</button>
      </PageHeader>,
    );

    expect(screen.getByRole("heading", { name: "Compare versions" })).toHaveClass("min-w-0", "truncate");
    expect(screen.getByRole("button", { name: "Pick" }).parentElement).toHaveClass("flex-auto", "min-w-0");
  });
});
