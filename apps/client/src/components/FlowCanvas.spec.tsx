import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import FlowCanvas from "@/components/FlowCanvas";
import type { UnifiedNode } from "@/lib/diffHelpers";

afterEach(() => vi.unstubAllGlobals());

describe("FlowCanvas showing one side of a comparison", () => {
  it("draws a card for every step, two of one name included", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const step = (key: string, name: string): UnifiedNode => ({
      key,
      name,
      position: { x: 0, y: 0 },
      type: "gmail.send_message",
      parameters: {},
      status: "unchanged",
      isGhost: false,
    });
    render(<FlowCanvas preparsedNodes={[step("start", "Start"), step("mail_1", "Send email"), step("mail_2", "Send email")]} preparsedEdges={[]} />);
    expect(screen.getAllByText("Send email")).toHaveLength(2);
    expect(screen.getByText("Start")).toBeInTheDocument();
  });
});
