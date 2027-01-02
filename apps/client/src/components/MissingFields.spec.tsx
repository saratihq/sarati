import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import MissingFields from "@/components/MissingFields";
import { STEP_NAME, type MissingField } from "@/lib/workflow-validation";

const gap = (nodeId: string, nodeName: string, label: string): MissingField => ({ nodeId, nodeName, field: label.toLowerCase(), label });
const to = gap("mail", "Send mail", "To");
const subject = gap("mail", "Send mail", "Subject");
const url = gap("call", "Call it", "URL");
const line = () => screen.getByRole("button");

describe("the header's line on what a save still waits for", () => {
  it.each([
    ["one field", [to], "Fill in to save: Send mail: To"],
    ["two of one step", [to, subject], "Fill in to save: Send mail: To, Subject"],
    ["one each of two steps", [to, url], "Fill in to save: Send mail: To · Call it: URL"],
  ])("says what to do and names %s", (_, missing, text) => {
    render(<MissingFields missing={missing} onOpen={() => {}} />);
    expect(line()).toHaveTextContent(new RegExp(`^${text}$`));
    expect(line()).toHaveAccessibleName(text);
  });

  it("gives the number beyond two, and every field by name on hover", () => {
    render(<MissingFields missing={[to, subject, url]} onOpen={() => {}} />);
    expect(line()).toHaveTextContent(/^3 required fields missing$/);
    expect(line().title).toBe("Fill in to save:\nSend mail: To, Subject\nCall it: URL");
  });

  it("doesn't call a name that is too long a missing field", () => {
    const name = "Send the report ".repeat(13);
    const long: MissingField = { nodeId: "mail", nodeName: name, field: STEP_NAME, label: "shorter name" };
    const { rerender } = render(<MissingFields missing={[long]} onOpen={() => {}} />);
    expect(line()).toHaveTextContent(/^Fill in to save: Send the report Sen…: shorter name$/);
    rerender(<MissingFields missing={[long, to, url]} onOpen={() => {}} />);
    expect(line()).toHaveTextContent(/^3 fields to fix$/);
  });

  it("cuts a long step name, never the field after it, and still says the whole name", () => {
    const name = "🎉 Send the weekly report to everyone";
    render(<MissingFields missing={[gap("mail", name, "To")]} onOpen={() => {}} />);
    expect(line()).toHaveTextContent(/^Fill in to save: 🎉 Send the weekly r…: To$/);
    expect(line()).toHaveAccessibleName(`Fill in to save: ${name}: To`);
    expect(line().title).toContain(name);
  });

  it("keeps two steps of the same name apart", () => {
    render(<MissingFields missing={[to, gap("other", "Send mail", "To")]} onOpen={() => {}} />);
    expect(line()).toHaveTextContent(/^Fill in to save: Send mail: To · Send mail: To$/);
  });

  it.each([["by click"], ["by key"]])("opens the first step with a gap, %s", async (how) => {
    const onOpen = vi.fn();
    render(<MissingFields missing={[url, to, subject]} onOpen={onOpen} />);
    if (how === "by click") await userEvent.click(line());
    else {
      await userEvent.tab();
      await userEvent.keyboard("{Enter}");
    }
    expect(onOpen.mock.calls).toEqual([["call"]]);
  });
});
