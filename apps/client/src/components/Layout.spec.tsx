import { Fragment, StrictMode } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import Layout from "@/components/Layout";
import { useAuth } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listOrgs: vi.fn(),
  listWaitingRuns: vi.fn(),
}));

const PERSONAL: api.OrgSummary = { id: "p1", name: "Me", is_personal: true, role: "owner" };

beforeEach(() => {
  api.setActiveOrgId(null);
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null });
  useAuth.setState({ user: { id: "u1", email: "mia@sarati.test", name: "Mia" } });
  vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [PERSONAL] } as Awaited<ReturnType<typeof api.listOrgs>>);
  vi.mocked(api.listWaitingRuns).mockResolvedValue({ runs: [] } as unknown as Awaited<ReturnType<typeof api.listWaitingRuns>>);
});

const openFromMenu = {
  "by keyboard": async (user: UserEvent, menu: HTMLElement) => {
    act(() => menu.focus());
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("menuitemradio", { name: /Personal/ })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Create organization" })).toHaveFocus();
    await user.keyboard("{Enter}");
  },
  "by pointer": async (user: UserEvent, menu: HTMLElement) => {
    await user.click(menu);
    await user.click(await screen.findByRole("menuitem", { name: "Create organization" }));
  },
};

const closeDialog = {
  "on Escape": (user: UserEvent) => user.keyboard("{Escape}"),
  "on Cancel": (user: UserEvent) => user.click(screen.getByRole("button", { name: "Cancel" })),
  "from its backdrop": (user: UserEvent) => user.click(screen.getByRole("dialog").parentElement!),
};

const cases = Object.keys(openFromMenu).flatMap((open) => Object.keys(closeDialog).map((close) => [open, close]));

describe.each([
  ["", Fragment],
  [", under StrictMode as in development", StrictMode],
])("Layout: Create organization from the account menu%s", (_, Mode) => {
  it.each(cases as Array<[keyof typeof openFromMenu, keyof typeof closeDialog]>)(
    "opened %s, takes what you type in its name field and hands focus back to the User menu when it closes %s",
    async (open, close) => {
      const user = userEvent.setup();
      render(
        <Mode>
          <Layout>
            <p>page</p>
          </Layout>
        </Mode>,
      );
      const menu = screen.getByRole("button", { name: "User menu" });

      await openFromMenu[open](user, menu);
      const field = await screen.findByPlaceholderText("Organization name");
      expect(field).toHaveFocus();
      await user.keyboard("Acme");
      expect(field).toHaveValue("Acme");
      await closeDialog[close](user);

      expect(screen.queryByRole("dialog", { name: "Create organization" })).not.toBeInTheDocument();
      expect(menu).toHaveFocus();
    },
  );
});

describe("Layout: the account menu", () => {
  const openByKeyboard = async (user: UserEvent) => {
    render(
      <Layout>
        <a href="/elsewhere">Page link</a>
      </Layout>,
    );
    const trigger = screen.getByRole("button", { name: "User menu" });
    act(() => trigger.focus());
    await user.keyboard("{Enter}");
    return { trigger, menu: await screen.findByRole("menu", { name: "User menu" }) };
  };

  it("says it opens a menu, and which choices it holds, the workspace you work in checked", async () => {
    const user = userEvent.setup();
    const { trigger, menu } = await openByKeyboard(user);

    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Create organization", "Settings", "Log out"]);
    expect(within(menu).getByRole("menuitemradio", { name: /Personal/ })).toHaveAttribute("aria-checked", "true");
  });

  it("opened by keyboard, puts focus on its first choice and moves through them with the arrows, End and Home", async () => {
    const user = userEvent.setup();
    await openByKeyboard(user);
    const personal = await screen.findByRole("menuitemradio", { name: /Personal/ });

    expect(personal).toHaveFocus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Settings" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("menuitem", { name: "Log out" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(personal).toHaveFocus();
  });

  const withOrganizations = () => {
    const org = (id: string, label: string): api.OrgSummary => ({ id, name: label, is_personal: false, role: "owner" });
    vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [PERSONAL, org("o-acme", "Acme"), org("o-apex", "Apex")] } as Awaited<
      ReturnType<typeof api.listOrgs>
    >);
  };

  it.each([
    ["ap", "Apex"],
    ["ac", "Acme"],
  ])("names each organization by its name alone, so typing %s moves to %s", async (typed, name) => {
    withOrganizations();
    const user = userEvent.setup();
    const { menu } = await openByKeyboard(user);
    const target = await within(menu).findByRole("menuitemradio", { name });

    expect(within(menu).getAllByRole("menuitemradio").map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(within(menu).getByRole("menuitemradio", { name: "Personal" })).toHaveFocus();
    await user.keyboard(typed);
    expect(target).toHaveFocus();
  });

  it.each([
    ["Enter", (user: UserEvent) => user.keyboard("{Enter}")],
    ["a click", (user: UserEvent) => user.click(screen.getByRole("menuitemradio", { name: "Personal" }))],
  ])("stays in the workspace you work in, never reloading, when %s chooses it again", async (_how, choose) => {
    withOrganizations();
    const switchOrg = vi.spyOn(useOrgs.getState(), "switchOrg").mockImplementation(() => {});
    const user = userEvent.setup();
    const { trigger, menu } = await openByKeyboard(user);
    expect(await within(menu).findByRole("menuitemradio", { name: "Acme" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitemradio", { name: "Personal" })).toHaveFocus();

    await choose(user);
    await vi.waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(switchOrg).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(trigger).toHaveFocus());
  });

  it("switches to the organization you choose", async () => {
    withOrganizations();
    const switchOrg = vi.spyOn(useOrgs.getState(), "switchOrg").mockImplementation(() => {});
    const user = userEvent.setup();
    const { menu } = await openByKeyboard(user);
    const acme = await within(menu).findByRole("menuitemradio", { name: "Acme" });

    await user.keyboard("{ArrowDown}");
    expect(acme).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(switchOrg).toHaveBeenCalledExactlyOnceWith("o-acme");
  });

  it.each([
    ["Escape", "{Escape}"],
    ["Tab", "{Tab}"],
    ["Shift+Tab", "{Shift>}{Tab}{/Shift}"],
  ])("closes on %s from any choice, handing focus back to the User menu", async (_key, keys) => {
    const user = userEvent.setup();
    const { trigger } = await openByKeyboard(user);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Settings" })).toHaveFocus();

    await user.keyboard(keys);
    await vi.waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await vi.waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });
});
