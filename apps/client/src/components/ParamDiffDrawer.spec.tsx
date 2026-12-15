import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import ParamDiffDrawer from "@/components/ParamDiffDrawer";
import { PageHeader } from "@/components/ui/page-header";

const layerOf = (el: Element) => Number(/(?:^|\s)z-\[?(\d+)\]?(?:\s|$)/.exec(el.className)?.[1] ?? 0);

describe("ParamDiffDrawer", () => {
  it("dims and covers the page header too, as a dialog over the whole page", () => {
    render(
      <>
        <PageHeader title="Compare versions" backLabel="Back to workflow" onBack={vi.fn()} />
        <ParamDiffDrawer
          detail={{ key: "Announce", name: "Announce", status: "modified", changes: [{ section: "parameters", path: "parameters.texts", kind: "modified", oldValue: "one", newValue: "two" }] }}
          onClose={vi.fn()}
        />
      </>,
    );
    const header = layerOf(screen.getByRole("banner"));
    const panel = screen.getByRole("dialog", { name: "Diff for Announce" });

    expect(layerOf(panel)).toBeGreaterThan(header);
    expect(layerOf(panel.previousElementSibling!)).toBeGreaterThan(header);
  });
});
