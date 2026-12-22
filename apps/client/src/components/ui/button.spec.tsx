import { useState } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { contrast, css, over, rgbaOf, tokensOf, type Rgba } from "@/app/tokens.testing";
import { Button, buttonVariants } from "@/components/ui/button";

const VARIANTS = ["default", "secondary", "ghost", "destructive", "success", "destructiveSolid", "ai", "link"] as const;

function Saves({ onSubmit }: { onSubmit: () => void }) {
  const [saving, setSaving] = useState(false);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setSaving(true);
        onSubmit();
      }}
    >
      <input aria-label="Name" />
      <Button type="submit" pending={saving}>
        {saving ? "Saving…" : "Save"}
      </Button>
    </form>
  );
}

describe("Button: pending", () => {
  it("keeps focus while what it started runs, says it is busy, and takes no second press", async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<Saves onSubmit={onSubmit} />);

    act(() => screen.getByRole("button", { name: "Save" }).focus());
    await user.keyboard("{Enter}");
    const saving = screen.getByRole("button", { name: "Saving…" });
    expect(saving).toHaveFocus();
    expect(saving).toHaveAttribute("aria-disabled", "true");
    expect(saving).toHaveAttribute("aria-busy", "true");
    expect(saving).toBeEnabled();

    await user.keyboard("{Enter}");
    await user.click(saving);
    await user.click(screen.getByRole("textbox", { name: "Name" }));
    await user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("drops focus to the page when disabled instead, as a browser does", async () => {
    function Disables() {
      const [off, setOff] = useState(false);
      return (
        <Button disabled={off} onClick={() => setOff(true)}>
          Go
        </Button>
      );
    }
    const user = userEvent.setup();
    render(<Disables />);

    act(() => screen.getByRole("button", { name: "Go" }).focus());
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Go" })).toBeDisabled();
    expect(document.body).toHaveFocus();
  });

  it("is an ordinary button when not pending", () => {
    render(<Button>Go</Button>);

    expect(screen.getByRole("button", { name: "Go" })).not.toHaveAttribute("aria-disabled");
    expect(screen.getByRole("button", { name: "Go" })).not.toHaveAttribute("aria-busy");
  });
});

describe("Button: focusableWhenDisabled", () => {
  function Sends({ onSend }: { onSend: () => void }) {
    const [sent, setSent] = useState(false);
    return (
      <Button
        disabled={sent}
        focusableWhenDisabled
        onClick={() => {
          setSent(true);
          onSend();
        }}
      >
        Send
      </Button>
    );
  }

  it("holds it off without dropping focus to the page, and takes no press while held", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    render(<Sends onSend={onSend} />);
    const send = screen.getByRole("button", { name: "Send" });

    act(() => send.focus());
    await user.keyboard("{Enter}");
    expect(send).toHaveFocus();
    expect(send).toBeEnabled();
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).not.toHaveAttribute("aria-busy");

    await user.keyboard("{Enter}");
    await user.click(send);
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});

describe("Button: how a held button looks", () => {
  const classes = (button: HTMLElement) => button.className.split(" ");

  const held = (variant: (typeof VARIANTS)[number], how: "pending" | "disabled but focusable") =>
    how === "pending" ? (
      <Button variant={variant} pending>
        Go
      </Button>
    ) : (
      <Button variant={variant} disabled focusableWhenDisabled>
        Go
      </Button>
    );

  it("marks a held button for the stylesheet's held variant, which covers both ways of holding it", () => {
    expect(css).toContain("@custom-variant held (&:is([data-pending], [data-disabled]));");
  });

  it.each(VARIANTS.flatMap((variant) => (["pending", "disabled but focusable"] as const).map((how) => [variant, how] as const)))(
    "never dims itself as a whole, so its focus ring stays whole, and greys its words and border under forced colors (%s, %s)",
    (variant, how) => {
      render(held(variant, how));
      const go = classes(screen.getByRole("button", { name: "Go" }));

      expect(go.filter((c) => c.includes("opacity") && c !== "disabled:opacity-50")).toEqual([]);
      expect(go).toEqual(expect.arrayContaining(["forced-colors:held:text-[color:GrayText]", "forced-colors:held:border-[color:GrayText]"]));
    },
  );

  it.each(VARIANTS)(
    "reacts to the pointer only while it is live, never while it holds itself (%s)",
    (variant) => {
      render(
        <Button variant={variant} pending>
          Go
        </Button>,
      );
      const hovers = classes(screen.getByRole("button", { name: "Go" })).filter((c) => c.includes("hover:"));

      expect(hovers).not.toEqual([]);
      expect(hovers.filter((c) => !c.startsWith("not-data-pending:not-data-disabled:hover:"))).toEqual([]);
    },
  );

  it("leaves the look of a button whose caller holds it with aria-disabled to that caller", () => {
    render(
      <Button aria-disabled className="data-[waiting]:opacity-50">
        Signing in...
      </Button>,
    );
    const signingIn = screen.getByRole("button", { name: "Signing in..." });

    expect(signingIn).not.toHaveAttribute("data-pending");
    expect(signingIn).not.toHaveAttribute("data-disabled");
    expect(classes(signingIn)).not.toContain("aria-disabled:opacity-50");
  });
});

const COLOUR = /^(?:\[(?:color:)?(.+)\]|(white|transparent))(?:\/(\d+))?$/;

function colourIn(expression: string, tokens: Record<string, string>): Rgba {
  if (expression === "white") return [255, 255, 255, 1];
  if (expression === "transparent") return [0, 0, 0, 0];
  const token = /^var\((--[\w-]+)\)$/.exec(expression);
  if (token) return rgbaOf(tokens[token[1]]);
  const mix = /^color-mix\(in_srgb,(.+)_(\d+)%,(.+)\)$/.exec(expression);
  if (!mix) throw new Error(`not a colour this reads: ${expression}`);
  const [a, b, share] = [colourIn(mix[1], tokens), colourIn(mix[3], tokens), Number(mix[2]) / 100];
  const alpha = a[3] * share + b[3] * (1 - share);
  return [0, 1, 2].map((i) => (a[i] * a[3] * share + b[i] * b[3] * (1 - share)) / alpha).concat(alpha) as Rgba;
}

function paintOf(classes: string[], utility: "bg" | "text" | "border", tokens: Record<string, string>): Rgba | null {
  for (const c of classes) {
    const value = c.startsWith(`${utility}-`) ? COLOUR.exec(c.slice(utility.length + 1)) : null;
    if (!value) continue;
    const [, inBrackets, named, percent = "100"] = value;
    const colour = colourIn(inBrackets ?? named, tokens);
    return [colour[0], colour[1], colour[2], (colour[3] * Number(percent)) / 100];
  }
  return null;
}

const half = ([r, g, b, a]: Rgba): Rgba => [r, g, b, a / 2];
const near = (a: Rgba, b: Rgba) => a.slice(0, 3).every((channel, i) => Math.abs(channel - b[i]) <= 1);

describe.each([":root", ".dark"] as const)("Button %s: what a held button paints on each surface, against the half-transparent whole it used to be", (theme) => {
  const tokens = tokensOf(theme);
  const grounds = ["surface", "surface-card", "surface-raised", "surface-node"].map((name) => [name, rgbaOf(tokens[`--orchestr-${name}`])] as const);

  describe.each(VARIANTS)("%s", (variant) => {
    const all = buttonVariants({ variant }).split(" ");
    const live = (utility: "bg" | "text" | "border") => paintOf(all, utility, tokens);
    const held = (utility: "bg" | "text" | "border") => paintOf(all.flatMap((c) => (c.startsWith("held:") ? [c.slice(5)] : [])), utility, tokens) ?? live(utility);
    const fill = live("bg")!;

    it.each(grounds)("fades its fill and border by half on %s, as the whole did", (_name, ground) => {
      const heldFill = over(held("bg")!, ground);
      const border = live("border");

      expect(near(heldFill, over(half(fill), ground))).toBe(true);
      if (border) expect(near(over(held("border")!, heldFill), over(half(over(border, fill)), ground))).toBe(true);
    });

    it.each(grounds)("keeps its words as far off its fill on %s as the whole did, give or take 15 percent", (_name, ground) => {
      const heldFill = over(held("bg")!, ground);
      const was = contrast(over(half(over(live("text")!, fill)), ground), over(half(fill), ground));
      const is = contrast(over(held("text")!, heldFill), heldFill);

      expect(is / was).toBeGreaterThanOrEqual(0.85);
      expect(is / was).toBeLessThanOrEqual(1.15);
    });
  });
});

const HOVER = "not-data-pending:not-data-disabled:hover:";

describe.each([":root", ".dark"] as const)("Button %s: its words against its fill, 4.5:1 or more as WCAG 1.4.3 asks", (theme) => {
  const tokens = tokensOf(theme);
  const token = (name: string) => rgbaOf(tokens[`--orchestr-${name}`]);
  const surfaces = ["surface", "surface-card", "surface-raised", "surface-node"].map((name) => [name, token(name)] as const);
  const dangerZone = ["the danger zone", over(token("danger-tint"), token("surface"))] as const;
  const seats = VARIANTS.flatMap((variant) =>
    [...surfaces, ...(variant === "destructive" ? [dangerZone] : [])].map(([name, ground]) => [variant, name, ground] as const),
  );

  it.each(seats)("%s on %s, at rest and under the pointer", (variant, _name, ground) => {
    const rest = buttonVariants({ variant }).split(" ");
    const hovered = rest.flatMap((c) => (c.startsWith(HOVER) ? [c.slice(HOVER.length)] : []));

    for (const classes of [rest, [...hovered, ...rest]]) {
      const fill = over(paintOf(classes, "bg", tokens)!, ground);
      expect(contrast(over(paintOf(classes, "text", tokens)!, fill), fill)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("Button: in a form", () => {
  it("is no submit button unless it says so: Enter in a field submits once and presses nothing else, and a click presses only it", async () => {
    const submit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const copy = vi.fn();
    const user = userEvent.setup();
    render(
      <form aria-label="Set up" onSubmit={submit}>
        <Button onClick={copy}>Copy</Button>
        <input aria-label="Code" />
      </form>,
    );

    await user.type(screen.getByRole("textbox", { name: "Code" }), "12345{Enter}");
    expect(copy).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(copy).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("submits when it says it does, by Enter in a field and by a click", async () => {
    const submit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const user = userEvent.setup();
    render(
      <form aria-label="Name" onSubmit={submit}>
        <input aria-label="Name" />
        <Button type="submit">Save</Button>
      </form>,
    );

    await user.type(screen.getByRole("textbox", { name: "Name" }), "Ada{Enter}");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("puts no type on an element it renders as", () => {
    render(
      <Button asChild>
        <a href="/x">Open</a>
      </Button>,
    );

    expect(screen.getByRole("link", { name: "Open" })).not.toHaveAttribute("type");
  });
});
