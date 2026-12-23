import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import CodeMirrorEditor from "@/components/CodeMirrorEditor";

let resolvedTheme = "light";
vi.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme }) }));

const focusedRules = () =>
  [...document.querySelectorAll("style")]
    .flatMap((style) => style.textContent?.match(/[^{}]*\.cm-focused\s*\{[^}]*\}/g) ?? [])
    .filter((rule) => /outline/.test(rule));

describe("CodeMirrorEditor: keyboard focus", () => {
  it("rings the whole editor in the focus colour, as every other field is, never leaving it unmarked", () => {
    render(<CodeMirrorEditor value="return 1;" language="js" onChange={vi.fn()} ariaLabel="Code" />);

    const rules = focusedRules();
    expect(rules.some((rule) => /outline:\s*2px solid var\(--orchestr-focus\)/.test(rule))).toBe(true);
    expect(rules.filter((rule) => /outline:\s*none/.test(rule))).toEqual([]);
  });
});

describe("CodeMirrorEditor: colours", () => {
  it.each([
    ["light", "`Total`", "rgb(204, 58, 0)"],
    ["dark", "// the total", "rgb(145, 155, 172)"],
  ])("draws code and line numbers in colours that can be read: %s", (theme, faint, colour) => {
    resolvedTheme = theme;
    render(<CodeMirrorEditor value={"// the total\nreturn `Total`;"} language="js" onChange={vi.fn()} ariaLabel="Code" />);

    expect(getComputedStyle(screen.getByText(faint)).color).toBe(colour);
    expect(getComputedStyle(screen.getByTestId("code-editor").querySelector(".cm-gutters")!).color).toBe("var(--orchestr-ink-subtle)");
  });
});
