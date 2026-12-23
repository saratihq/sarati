import { Fragment, StrictMode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { openExample } from "@/api/templates";
import Layout from "@/components/Layout";
import { draftKeyOf, loadDrafts, saveDraft } from "@/lib/drafts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { useAuth } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock("@/api/templates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/templates")>()),
  openExample: vi.fn(),
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listOrgs: vi.fn(),
  listWaitingRuns: vi.fn(),
  listCallableWorkflows: vi.fn(),
  signOut: vi.fn(),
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
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Create organization", "Settings", "Sign out"]);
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
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(personal).toHaveFocus();
  });

  it("signs out at once without unsaved edits; with them it asks first, by keyboard alone, and a no hands focus back", async () => {
    writeLocalSession(`h.${btoa(JSON.stringify({ sub: "u1" })).replace(/=+$/, "")}.s`, new Date(Date.now() + 86_400_000).toISOString());
    saveDraft("u1", draftKeyOf("u1", "wf_1", "a"), { ir: { nodes: [] }, name: "Orders", savedAt: "2026-12-22T09:00:00.000Z" });
    const user = userEvent.setup();
    const { trigger } = await openByKeyboard(user);
    await user.keyboard("{End}{Enter}");
    expect(await screen.findByRole("dialog", { name: "Sign out?" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(trigger).toHaveFocus();
    expect([vi.mocked(api.signOut).mock.calls.length, loadDrafts("u1", "wf_1").length]).toEqual([0, 1]);

    localStorage.clear();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu", { name: "User menu" });
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(api.signOut).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    clearLocalSession();
  });

  it("says it is signing out on the User menu's button until the service answers, and takes no second press meanwhile, and is that menu again, with focus, when it fails", async () => {
    let fail = (_: Error) => {};
    vi.mocked(api.signOut).mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const user = userEvent.setup();
    const { trigger } = await openByKeyboard(user);
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(api.signOut).toHaveBeenCalledTimes(1));
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAccessibleName("Signing out…");
    expect(trigger).toHaveTextContent("Signing out…");
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(document.querySelector('p[aria-live="polite"]')).toHaveTextContent("Signing out…");

    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(api.signOut).toHaveBeenCalledTimes(1);

    await act(async () => fail(new Error("Can't reach the Sarati server.")));
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAccessibleName("User menu");
    expect(trigger).not.toHaveTextContent("Signing out…");
    expect(trigger).not.toHaveAttribute("aria-busy");
    expect(document.querySelector('p[aria-live="polite"]')).toBeEmptyDOMElement();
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

  it("says the organizations are on their way until they are there, instead of showing none", async () => {
    const list = Promise.withResolvers<Awaited<ReturnType<typeof api.listOrgs>>>();
    vi.mocked(api.listOrgs).mockReturnValue(list.promise);
    const { menu } = await openByKeyboard(userEvent.setup());
    expect(within(menu).getByText("Loading your organizations…")).toBeInTheDocument();

    list.resolve({ orgs: [PERSONAL] });
    expect(await within(menu).findByRole("menuitemradio", { name: "Personal" })).toBeInTheDocument();
    expect(within(menu).queryByText("Loading your organizations…")).toBeNull();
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

describe("Layout: the header's links", () => {
  const header = () => {
    render(
      <Layout>
        <p>page</p>
      </Layout>,
    );
    return screen.getByRole("banner");
  };

  it("puts Connect an agent, then Star on GitHub, then Help, before the account menu", () => {
    const banner = header();
    const order = [
      within(banner).getByRole("button", { name: "Connect an agent" }),
      within(banner).getByRole("link", { name: /Star on GitHub/ }),
      within(banner).getByRole("button", { name: "Help" }),
      within(banner).getByRole("button", { name: "User menu" }),
    ];
    for (const [i, el] of order.slice(1).entries()) expect(order[i].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("stars the repository in a new tab, asking GitHub for nothing", () => {
    const star = within(header()).getByRole("link", { name: "Star on GitHub (opens in a new tab)" });
    expect(star).toHaveAttribute("href", "https://github.com/saratihq/sarati");
    expect(star).toHaveAttribute("target", "_blank");
    expect(star).toHaveAttribute("rel", "noreferrer noopener");
  });

  it("opens Help by keyboard onto the example, then the documentation and Report a problem, each in a new tab", async () => {
    const user = userEvent.setup();
    const help = within(header()).getByRole("button", { name: "Help" });
    act(() => help.focus());
    await user.keyboard("{Enter}");

    const menu = await screen.findByRole("menu", { name: "Help" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Open the example",
      "Documentation (opens in a new tab)",
      "Report a problem (opens in a new tab)",
    ]);
    expect(items[0]).toHaveFocus();
    expect(items[1]).toHaveAttribute("href", "https://docs.sarati.io");
    expect(items[2]).toHaveAttribute("href", "https://github.com/saratihq/sarati/issues/new");
    for (const link of items.slice(1)) expect(link).toHaveAttribute("target", "_blank");
    await user.keyboard("{ArrowDown}");
    expect(items[1]).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(help).toHaveFocus();
  });

  it("opens the example from Help, which says so until it is there", async () => {
    const answer = Promise.withResolvers<{ workflow_id: string }>();
    vi.mocked(openExample).mockReturnValue(answer.promise);
    const user = userEvent.setup();
    const help = within(header()).getByRole("button", { name: "Help" });
    act(() => help.focus());
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");

    expect(help).toHaveAttribute("aria-busy", "true");
    await user.click(help);
    await user.click(await screen.findByRole("menuitem", { name: "Open the example" }));
    expect(openExample).toHaveBeenCalledTimes(1);
    await act(async () => answer.resolve({ workflow_id: "wf-example" }));
    expect(push.mock.calls).toEqual([["/workflows/wf-example/edit"]]);
    expect(help).toHaveAttribute("aria-busy", "false");
  });

  it("opens Connect an agent by keyboard, outside the blurred header that would hold its overlay, and hands focus back to it on Escape", async () => {
    vi.mocked(api.listCallableWorkflows).mockResolvedValue({ workflows: [] });
    const user = userEvent.setup();
    const connect = within(header()).getByRole("button", { name: "Connect an agent" });
    act(() => connect.focus());
    await user.keyboard("{Enter}");

    const dialog = await screen.findByRole("dialog", { name: "Connect an agent" });
    expect(dialog.closest("header")).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(connect).toHaveFocus();
  });
});

describe("Layout: the page inside it", () => {
  it("scrolls in the frame's own box, so no page has to bring one", () => {
    render(
      <Layout>
        <p>A long page</p>
      </Layout>,
    );
    const page = screen.getByRole("main");
    expect(page).toHaveClass("flex-1", "overflow-y-auto");
    expect(page).toContainElement(screen.getByText("A long page"));
  });
});
