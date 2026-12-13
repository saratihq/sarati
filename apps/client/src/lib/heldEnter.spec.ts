import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardHeldEnter } from "@/lib/heldEnter";

const pair = () => {
  const [first, second] = ["first", "second"].map((label) => {
    const button = document.createElement("button");
    button.textContent = label;
    return document.body.appendChild(button);
  });
  return { first, second };
};
const pressed = (on: Element, key: string, repeat: boolean) => fireEvent.keyDown(on, { key, repeat });

afterEach(() => document.body.replaceChildren());

describe("guardHeldEnter, installed", () => {
  beforeEach(guardHeldEnter);

  it("swallows a held Enter's repeat that lands off where it went down, and only that", () => {
    const { first, second } = pair();

    pressed(first, "Enter", false);
    expect(pressed(first, "Enter", true)).toBe(true);
    expect(pressed(second, "Enter", true)).toBe(false);
  });

  it.each(["Tab", "ArrowDown", " "])("lets a held %j keep going wherever focus moves", (key) => {
    const { first, second } = pair();

    pressed(first, "Enter", false);
    pressed(first, key, false);
    expect(pressed(second, key, true)).toBe(true);
  });
});

describe("guardHeldEnter, uninstalled", () => {
  it("guards nothing", () => {
    const { first, second } = pair();
    guardHeldEnter()();

    pressed(first, "Enter", false);
    expect(pressed(second, "Enter", true)).toBe(true);
  });
});
