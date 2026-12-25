import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import NodeIcon, { nodeIconKind } from "@/components/NodeIcon";

const drawn = (type: string) => render(<NodeIcon nodeType={type} />).container.querySelector("svg")?.innerHTML;

describe("the icons of the steps that have to do with time", () => {
  const TIMED = ["orchestr:schedule", "orchestr:wait_for_event", "orchestr:wait_for_duration"];

  it.each(TIMED)("%s has one of its own, not its initials", (type) => {
    expect(nodeIconKind(type)).toBe("glyph");
  });

  it("no two of them share one", () => {
    expect(new Set(TIMED.map(drawn)).size).toBe(TIMED.length);
  });
});

it("a Reply step has an icon of its own", () => {
  expect(nodeIconKind("orchestr:respond")).toBe("glyph");
});

it("a trigger called by another workflow has the icon of the step that calls it", () => {
  expect(nodeIconKind("orchestr:tool_trigger")).toBe("glyph");
  expect(drawn("orchestr:tool_trigger")).toBe(drawn("orchestr:call_workflow"));
});
