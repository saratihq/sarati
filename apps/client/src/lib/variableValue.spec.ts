import { describe, expect, it } from "vitest";
import { readTyped, VARIABLE_NAME } from "@/lib/variableValue";

describe("readTyped", () => {
  it.each([
    ["1500", 1500],
    [" 0.5 ", 0.5],
    ["-1.50", -1.5],
    ["+7", 7],
    [".5", 0.5],
    ["1e3", 1000],
    ["15e-1", 1.5],
    ["0", 0],
    ["-0.0", 0],
    ["0.1", 0.1],
    ["9007199254740991", 9007199254740991],
  ])("reads the number %s", (typed, value) => {
    const read = readTyped("number", typed);
    expect("value" in read && Number(read.value) === value).toBe(true);
  });

  it.each(["abc", "1,5", "1 000", "0x10", ".", "-", "1e", "Infinity", "12€"])("refuses %s as a number", (typed) => {
    expect(readTyped("number", typed)).toEqual({ problem: expect.stringMatching(/^Not a number\./) as string });
  });

  it.each(["0123", "-007", "00", "+01.5"])("refuses %s, whose 0 in front a number would drop", (typed) => {
    expect(readTyped("number", typed)).toEqual({ problem: expect.stringMatching(/^A number has no 0 in front\./) as string });
  });

  it.each(["12345678901234567890", "0.12345678901234567890", "9007199254740993", "9007199254740992", "1e21", "1e400", "1e-400"])(
    "refuses %s, which a number would not keep as it was typed",
    (typed) => {
      expect(readTyped("number", typed)).toEqual({ problem: expect.stringMatching(/^Too long to be kept exactly\./) as string });
    },
  );

  it("tells nothing set from an empty text, and an emptied number from both", () => {
    expect(readTyped("text", null)).toEqual({ value: null });
    expect(readTyped("text", "")).toEqual({ value: "" });
    expect(readTyped("text", " a\nb ")).toEqual({ value: " a\nb " });
    expect(readTyped("number", "")).toEqual({ value: null });
  });

  it("reads true and false, and what was typed for another type as nothing", () => {
    expect(["true", "false", "yes", null].map((typed) => readTyped("boolean", typed))).toEqual([
      { value: true },
      { value: false },
      { value: null },
      { value: null },
    ]);
  });
});

it("takes a name as the service does", () => {
  const fits = ["channel", "vip_limit", "a1", "a".repeat(50)];
  const not = ["", "1st", "_a", "Channel", "vip limit", "vip-limit", "é", "a".repeat(51)];
  expect(fits.filter((name) => !VARIABLE_NAME.test(name))).toEqual([]);
  expect(not.filter((name) => VARIABLE_NAME.test(name))).toEqual([]);
});
