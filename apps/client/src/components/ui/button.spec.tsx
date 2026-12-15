import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { useState } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../app/globals.css"), "utf8");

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
    "dims its fill and words, never itself, so its focus ring stays whole (%s, %s)",
    (variant, how) => {
      render(held(variant, how));
      const go = classes(screen.getByRole("button", { name: "Go" }));

      expect(go.filter((c) => c.includes("opacity") && c !== "disabled:opacity-50")).toEqual([]);
      expect(go.filter((c) => /^held:text-.+\/50$/.test(c))).toHaveLength(1);
      if (variant !== "ghost" && variant !== "link") expect(go.filter((c) => /^held:bg-.+\/50$/.test(c))).toHaveLength(1);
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
