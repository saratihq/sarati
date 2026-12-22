import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { contrast, over, rgbaOf, tokensOf } from "@/app/tokens.testing";
import ComposerPanelHeader from "@/components/ComposerPanelHeader";

it.each([":root", ".dark"] as const)("ComposerPanelHeader %s: its AI badge reads 4.5:1 or more on every surface", (theme) => {
  render(<ComposerPanelHeader onClose={vi.fn()} />);
  const { style } = screen.getByText("AI");
  const tokens = tokensOf(theme);
  const colour = (value: string) => rgbaOf(tokens[/^var\((--[\w-]+)\)$/.exec(value)![1]]);

  for (const surface of ["surface", "surface-card", "surface-raised", "surface-node"]) {
    const ground = over(colour(style.background), rgbaOf(tokens[`--orchestr-${surface}`]));
    expect(contrast(colour(style.color), ground)).toBeGreaterThanOrEqual(4.5);
  }
});
