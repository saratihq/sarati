import { useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Menu, MenuChoice, MenuChoices, MenuItem, MenuLink } from "@/components/ui/menu";

const chose = vi.fn();
const created = vi.fn();

function Workspaces({ names }: { names: string[] }) {
  const [value, setValue] = useState(names[0]);
  return (
    <Menu trigger={<button>Workspaces</button>}>
      <MenuChoices
        label="Organization"
        value={value}
        onChange={(next) => {
          setValue(next);
          chose(next);
        }}
      >
        {names.map((name) => (
          <MenuChoice key={name} value={name} label={name} mark={name[0]} />
        ))}
      </MenuChoices>
      <MenuItem onSelect={created}>Create organization</MenuItem>
      <MenuItem onSelect={() => {}}>Settings</MenuItem>
    </Menu>
  );
}

const openWith = async (user: UserEvent, names = ["Personal", "Acme", "Apex"]) => {
  render(<Workspaces names={names} />);
  act(() => screen.getByRole("button", { name: "Workspaces" }).focus());
  await user.keyboard("{Enter}");
  const menu = await screen.findByRole("menu");
  expect(within(menu).getByRole("menuitemradio", { name: names[0] })).toHaveFocus();
  return menu;
};

const choice = (menu: HTMLElement, name: string) =>
  within(menu).queryByRole("menuitemradio", { name }) ?? within(menu).getByRole("menuitem", { name });

afterEach(() => {
  vi.useRealTimers();
});

describe("Menu: typing", () => {
  it.each([
    ["ap", "Apex"],
    ["ac", "Acme"],
    ["AP", "Apex"],
    ["cr", "Create organization"],
  ])("moves to the first choice whose name starts with every letter typed: %s is %s", async (typed, name) => {
    const user = userEvent.setup();
    const menu = await openWith(user);

    await user.keyboard(typed);
    expect(choice(menu, name)).toHaveFocus();
  });

  it("steps through the choices starting with a letter typed again and again", async () => {
    const user = userEvent.setup();
    const menu = await openWith(user);

    await user.keyboard("a");
    expect(within(menu).getByRole("menuitemradio", { name: "Acme" })).toHaveFocus();
    await user.keyboard("a");
    expect(within(menu).getByRole("menuitemradio", { name: "Apex" })).toHaveFocus();
    await user.keyboard("a");
    expect(within(menu).getByRole("menuitemradio", { name: "Acme" })).toHaveFocus();
  });

  it("reads a space typed after a letter as part of the name, not as a choice", async () => {
    const user = userEvent.setup();
    const menu = await openWith(user, ["Personal", "Acme Corp", "Acme Labs"]);

    await user.keyboard("acme l");
    expect(within(menu).getByRole("menuitemradio", { name: "Acme Labs" })).toHaveFocus();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(chose).not.toHaveBeenCalled();
  });

  it("takes a space with nothing typed as the choice", async () => {
    const user = userEvent.setup();
    await openWith(user);

    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown} ");
    expect(created).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("starts over after a second without a key", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const menu = await openWith(user);

    await user.keyboard("ap");
    expect(within(menu).getByRole("menuitemradio", { name: "Apex" })).toHaveFocus();
    act(() => vi.advanceTimersByTime(1000));
    await user.keyboard("s");
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toHaveFocus();
  });

  it("starts over each time it opens", async () => {
    const user = userEvent.setup();
    const menu = await openWith(user);
    await user.keyboard("ap{Escape}");
    expect(menu).not.toBeInTheDocument();

    await user.keyboard("{Enter}");
    const again = await screen.findByRole("menu");
    await user.keyboard("s");
    expect(within(again).getByRole("menuitem", { name: "Settings" })).toHaveFocus();
  });
});

describe("Menu: more choices than fit", () => {
  it("is no taller than the room Radix measures under its button, and scrolls", async () => {
    const menu = await openWith(userEvent.setup());
    const room = "--radix-dropdown-menu-content-available-height";
    expect(menu.style.getPropertyValue(room)).not.toBe("");
    expect(menu).toHaveClass(`max-h-(${room})`, "overflow-y-auto");
  });
});

describe("Menu: the highlighted choice", () => {
  it("leaves its focus ring to the stylesheet, which keeps it where forced colors take the fill away", async () => {
    const user = userEvent.setup();
    const menu = await openWith(user);

    await user.hover(within(menu).getByRole("menuitem", { name: "Settings" }));
    for (const item of [...within(menu).getAllByRole("menuitemradio"), ...within(menu).getAllByRole("menuitem")]) {
      expect(item.style.outline).toBe("");
    }
  });
});

describe("MenuLink", () => {
  it.each(["{Enter}", " "])("follows its link on %s, closing the menu", async (key) => {
    const user = userEvent.setup();
    const followed = vi.fn();
    render(
      <Menu trigger={<button>Help</button>}>
        <MenuLink href="https://docs.example" label="Documentation" icon={<span />} />
      </Menu>,
    );
    act(() => screen.getByRole("button", { name: "Help" }).focus());
    await user.keyboard("{Enter}");
    const link = await screen.findByRole("menuitem", { name: /^Documentation/ });
    const follow = (e: MouseEvent) => {
      e.preventDefault();
      followed((e.target as HTMLElement).closest("a")?.getAttribute("href"), link.getAttribute("target"));
    };
    document.addEventListener("click", follow);
    onTestFinished(() => document.removeEventListener("click", follow));

    expect(link).toHaveFocus();
    await user.keyboard(key);
    expect(followed).toHaveBeenCalledWith("https://docs.example", "_blank");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
