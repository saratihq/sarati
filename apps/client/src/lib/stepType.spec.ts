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

  it.each([
    ["parameters.timezone", "Timezone"],
    ["parameters.interval_minutes", "Interval Minutes"],
    ["parameters.spreadsheetId", "Spreadsheet ID"],
    ["settings.execution_order", "Execution Order"],
    ["credentials", "Credentials"],
    ["parameters", "Parameters"],
    ["parameters.data['user.name'].first_name", "Data › user.name › first_name"],
    ["parameters.data['never closes", "parameters.data['never closes"],
  ])("calls the field at %s by a name, the keys inside its value as they are: %s", (path, name) => {
    expect(fieldInWords(path)).toBe(name);
  });

  it("tells the step's own name and type from a field called the same", () => {
    expect(fieldInWords("name", "a", "b")).toBe("Step name");
    expect(fieldInWords("parameters.name", "a", "b")).toBe("Name");
    expect(fieldInWords("parameters.node_type", "orchestr:trigger", "b")).toBe("Node Type");
  });

  it("leaves the value of every other field as it is", () => {
    expect(typeInWords("parameters.node_type", "orchestr:webhook")).toBe("orchestr:webhook");
    expect(typeInWords("node_type", undefined)).toBeUndefined();
  });
});
