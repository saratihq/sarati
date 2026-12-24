import { describe, expect, it } from "vitest";
import { fieldInWords, stepTypeLabel, typeInWords } from "@/lib/stepType";

describe("stepTypeLabel", () => {
  it.each([
    ["orchestr:trigger", "Manual start"],
    ["orchestr:webhook", "Webhook"],
    ["orchestr:tool_trigger", "Called by another workflow"],
    ["orchestr:code", "Code"],
    ["orchestr:agent", "AI Agent"],
    ["gmail.send_email", "Gmail · Send email"],
    ["outlook.send_email", "Outlook · Send email"],
  ])("says %s as %s", (type, label) => {
    expect(stepTypeLabel(type)).toBe(label);
  });
});

describe("a changed step type", () => {
  it("is the trigger's where either side is one, and a step's type anywhere else", () => {
    expect(fieldInWords("node_type", "orchestr:trigger", "gmail.new_email")).toBe("Trigger");
    expect(fieldInWords("node_type", "gmail.send_email", "slack.send_message")).toBe("Type");
    expect(fieldInWords("type_version", 1, 2)).toBe("Type version");
  });

  it("leaves every other field, and its value, as they are", () => {
    expect(fieldInWords("parameters.node_type", "a", "b")).toBe("parameters.node_type");
    expect(typeInWords("parameters.node_type", "orchestr:webhook")).toBe("orchestr:webhook");
    expect(typeInWords("node_type", undefined)).toBeUndefined();
  });
});
