import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PageHeader } from "@/components/ui/page-header";

describe("PageHeader", () => {
  it("is drawn at the height the page keeps clear of it, and marks itself for that", () => {
    render(<PageHeader title="Settings" backLabel="Back" onBack={vi.fn()} />);
    const header = screen.getByRole("banner");

    expect(header).toHaveAttribute("data-page-header");
    expect(header).toHaveClass("sticky", "top-0", "h-[var(--orchestr-page-header-height)]");
  });
});
