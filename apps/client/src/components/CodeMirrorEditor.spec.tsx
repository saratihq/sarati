import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import CodeMirrorEditor from "@/components/CodeMirrorEditor";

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
