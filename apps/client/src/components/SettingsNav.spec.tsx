import { Fragment, StrictMode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import type { OrgSummary } from "@/api/client";
import { ringRoom } from "@/app/tokens.testing";
import SettingsShell from "@/components/SettingsShell";
import { useOrgs } from "@/store/useOrgs";

let pathname = "/settings";
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }), usePathname: () => pathname }));
vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), listOrgs: vi.fn() }));

const listOrgs = vi.mocked(api.listOrgs);
type Orgs = Awaited<ReturnType<typeof api.listOrgs>>;

// The org store's in-flight load is module-wide, so a list left open would stall every later test.
const unsettled: PromiseWithResolvers<Orgs>[] = [];
function nextList() {
  const list = Promise.withResolvers<Orgs>();
  listOrgs.mockReturnValueOnce(list.promise);
  unsettled.push(list);
  return list;
}

const PERSONAL: OrgSummary = { id: "p1", name: "Me", is_personal: true, role: "owner" };
const ACME: OrgSummary = { id: "org_acme", name: "Acme Robotics", is_personal: false, role: "admin" };
const GLOBEX: OrgSummary = { id: "org_globex", name: "Globex", is_personal: false, role: "member" };

function workingIn(org: OrgSummary | null) {
  api.setActiveOrgId(org?.id ?? null);
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: org?.id ?? null });
  listOrgs.mockResolvedValue({ orgs: [PERSONAL, ACME, GLOBEX] } as Orgs);
}

const nav = () => screen.getByRole("navigation", { name: "Settings" });

beforeEach(() => {
  pathname = "/settings";
  vi.clearAllMocks();
});

afterEach(async () => {
  for (const list of unsettled.splice(0)) list.reject(new Error("the test ended"));
  await new Promise((r) => setTimeout(r, 0));
  api.setActiveOrgId(null);
});

describe("SettingsNav: Account", () => {
  it("links each account page, marking the one open", async () => {
    workingIn(null);
    pathname = "/settings/keys";
    render(<SettingsShell>page</SettingsShell>);

    const account = within(nav()).getByRole("group", { name: "Account" });
    const links = within(account).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Profile", "/settings"],
      ["Security", "/settings/security"],
      ["Keys", "/settings/keys"],
      ["Preferences", "/settings/preferences"],
    ]);
    expect(within(account).getByRole("link", { name: "Keys" })).toHaveAttribute("aria-current", "page");
    expect(within(account).getByRole("link", { name: "Profile" })).not.toHaveAttribute("aria-current");
    await screen.findByRole("button", { name: "New organization" });
  });

  it("goes Back to the dashboard", async () => {
    workingIn(null);
    render(<SettingsShell>page</SettingsShell>);

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(push).toHaveBeenCalledWith("/");
  });
});

describe("SettingsNav: Organization", () => {
  it("while you work in an organization, shows only that one, by name, linking to its page", async () => {
    workingIn(ACME);
    pathname = "/settings/organizations/org_acme";
    render(<SettingsShell>page</SettingsShell>);

    const group = within(nav()).getByRole("group", { name: "Organization" });
    const link = await within(group).findByRole("link", { name: /Acme Robotics/ });
    expect(link).toHaveAttribute("href", "/settings/organizations/org_acme");
    expect(link).toHaveAttribute("aria-current", "page");
    expect(within(group).queryByRole("button")).not.toBeInTheDocument();
  });

  it("in your personal workspace, offers New organization and says where switching lives", async () => {
    workingIn(null);
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    const group = within(nav()).getByRole("group", { name: "Organization" });
    await user.click(await within(group).findByRole("button", { name: "New organization" }));
    expect(within(group).getByText("Switch organizations from your account menu.")).toBeInTheDocument();
    expect(within(group).queryByRole("link")).not.toBeInTheDocument();
    const dialog = await screen.findByRole("dialog", { name: "Create organization" });
    expect(within(dialog).getByRole("button", { name: "Create" })).toHaveAttribute("data-variant", "ai");
  });

  it.each([
    ["", Fragment],
    [", under StrictMode as in development", StrictMode],
  ])("takes what you type in New organization's name field, and hands focus back to it when its dialog closes on Escape%s", async (_, Mode) => {
    workingIn(null);
    const user = userEvent.setup();
    render(
      <Mode>
        <SettingsShell>page</SettingsShell>
      </Mode>,
    );

    const create = await within(nav()).findByRole("button", { name: "New organization" });
    await user.click(create);
    const field = await screen.findByPlaceholderText("Organization name");
    expect(field).toHaveFocus();
    await user.keyboard("Acme");
    expect(field).toHaveValue("Acme");
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog", { name: "Create organization" })).not.toBeInTheDocument();
    expect(create).toHaveFocus();
  });

  it.each([
    ["an organization", ACME],
    ["the personal workspace", null],
  ])("never lists or switches to another organization while you work in %s", async (_, org) => {
    workingIn(org);
    const switchOrg = vi.spyOn(useOrgs.getState(), "switchOrg");
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);
    await waitFor(() => expect(useOrgs.getState().loaded).toBe(true));

    expect(screen.queryByText("Globex")).not.toBeInTheDocument();
    if (!org) expect(screen.queryByText("Acme Robotics")).not.toBeInTheDocument();
    for (const control of within(nav()).queryAllByRole("button")) {
      if (control.textContent !== "New organization") await user.click(control);
    }
    expect(switchOrg).not.toHaveBeenCalled();
    expect(api.getActiveOrgId()).toBe(org?.id ?? null);
  });

  it("holds the group's place while your workspaces load", async () => {
    workingIn(ACME);
    let answer: (value: Orgs) => void = () => undefined;
    listOrgs.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<SettingsShell>page</SettingsShell>);

    expect(within(nav()).getByRole("status", { name: "Loading your organization" })).toBeInTheDocument();
    answer({ orgs: [PERSONAL, ACME] } as Orgs);
    expect(await within(nav()).findByRole("link", { name: /Acme Robotics/ })).toBeInTheDocument();
  });

  it("says when your workspaces couldn't load, and loads them again on Retry", async () => {
    workingIn(ACME);
    listOrgs.mockRejectedValueOnce(new Error("down"));
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    const group = within(nav()).getByRole("group", { name: "Organization" });
    await user.click(await within(group).findByRole("button", { name: "Retry" }));
    expect(await within(group).findByRole("link", { name: /Acme Robotics/ })).toBeInTheDocument();
  });

  it("keeps focus on Retry while it loads again and when that fails, and hands it to the group once your organization loads", async () => {
    workingIn(ACME);
    listOrgs.mockRejectedValueOnce(new Error("down"));
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    const group = within(nav()).getByRole("group", { name: "Organization" });
    const failing = nextList();
    (await within(group).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(within(group).getByRole("button", { name: "Retrying…" })).toHaveFocus();

    await act(async () => failing.reject(new Error("down")));
    expect(within(group).getByRole("button", { name: "Retry" })).toHaveFocus();

    const working = nextList();
    await user.keyboard("{Enter}");
    await act(async () => working.resolve({ orgs: [PERSONAL, ACME] } as Orgs));
    const loaded = within(nav()).getByRole("group", { name: "Organization" });
    expect(loaded).toHaveFocus();
    expect(loaded).toHaveAttribute("tabindex", "-1");

    await user.tab();
    expect(within(loaded).getByRole("link", { name: /Acme Robotics/ })).toHaveFocus();
    expect(loaded).not.toHaveAttribute("tabindex");
  });

  it("in your personal workspace, hands a working Retry's focus to the group, where Enter opens nothing", async () => {
    workingIn(null);
    listOrgs.mockRejectedValueOnce(new Error("down"));
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    (await within(nav()).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    const create = await within(nav()).findByRole("button", { name: "New organization" });
    const group = within(nav()).getByRole("group", { name: "Organization" });
    await waitFor(() => expect(group).toHaveFocus());
    await user.keyboard("{Enter}{Enter}");
    expect(screen.queryByRole("dialog", { name: "Create organization" })).not.toBeInTheDocument();

    await user.tab();
    expect(create).toHaveFocus();
  });

  it("leaves focus where you moved it while Retry loaded", async () => {
    workingIn(ACME);
    listOrgs.mockRejectedValueOnce(new Error("down"));
    const user = userEvent.setup();
    render(
      <SettingsShell>
        <button type="button">On the page</button>
      </SettingsShell>,
    );

    const group = within(nav()).getByRole("group", { name: "Organization" });
    const working = nextList();
    await user.click(await within(group).findByRole("button", { name: "Retry" }));
    await user.click(screen.getByRole("button", { name: "On the page" }));
    await act(async () => working.resolve({ orgs: [PERSONAL, ACME] } as Orgs));

    expect(within(group).getByRole("link", { name: /Acme Robotics/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "On the page" })).toHaveFocus();
  });

  it("after a Retry that failed, leaves focus alone when your organization loads from elsewhere", async () => {
    workingIn(ACME);
    listOrgs.mockRejectedValueOnce(new Error("down"));
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    const group = within(nav()).getByRole("group", { name: "Organization" });
    const failing = nextList();
    await user.click(await within(group).findByRole("button", { name: "Retry" }));
    await act(async () => failing.reject(new Error("down")));
    within(group).getByRole("button", { name: "Retry" }).blur();

    await act(() => useOrgs.getState().fetchOrgs({ force: true }));
    expect(within(group).getByRole("link", { name: /Acme Robotics/ })).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });
});

describe("SettingsNav: the phone strip", () => {
  const ORG_PAGE = "/settings/organizations/org_acme";

  async function scrolledTo({ strip, left, width }: { strip: number; left: number; width: number }) {
    const isOrgLink = (el: Element) => el.getAttribute("href") === ORG_PAGE;
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      return this.tagName === "NAV" ? strip : 0;
    });
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
      return this.tagName === "NAV" ? left + width + 200 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      return isOrgLink(this) ? left : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return isOrgLink(this) ? width : 0;
    });
    workingIn(ACME);
    pathname = ORG_PAGE;
    render(<SettingsShell>page</SettingsShell>);
    await within(nav()).findByRole("link", { name: /Acme Robotics/ });
    return nav().scrollLeft;
  }

  // jsdom misreads :focus-visible from a second Tab on, so each test says whether the focus it moves shows its ring.
  const scrolledIntoView = ({ ringShows }: { ringShows: boolean }) => {
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" ? ringShows : matches.call(this, selector);
    });
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    return scrollIntoView;
  };

  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("brings the item Tab or Shift+Tab moves to wholly into the strip, its ring included", async () => {
    const scrollIntoView = scrolledIntoView({ ringShows: true });
    workingIn(ACME);
    pathname = "/settings/keys";
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    const org = await within(nav()).findByRole("link", { name: /Acme Robotics/ });
    const [profile, security, keys, preferences] = within(within(nav()).getByRole("group", { name: "Account" })).getAllByRole("link");
    screen.getByRole("button", { name: "Back" }).focus();
    await user.tab();
    expect(profile).toHaveFocus();
    await user.tab();
    await user.tab();
    await user.tab();
    await user.tab();
    expect(org).toHaveFocus();
    await user.tab({ shift: true });

    expect(scrollIntoView.mock.contexts).toEqual([profile, security, keys, preferences, org, preferences]);
    for (const call of scrollIntoView.mock.calls) expect(call).toEqual([{ block: "nearest", inline: "nearest" }]);
    for (const item of [profile, org]) expect(item.matches(ringRoom.selector)).toBe(true);
  });

  it("leaves the strip still when an item is pressed, so it never slides out from under the pointer", async () => {
    const scrollIntoView = scrolledIntoView({ ringShows: false });
    workingIn(ACME);
    pathname = "/settings/keys";
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    await within(nav()).findByRole("link", { name: /Acme Robotics/ });
    const profile = within(nav()).getByRole("link", { name: "Profile" });
    await user.click(profile);
    expect(profile).toHaveFocus();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("brings the group a working Retry hands focus to wholly into the strip, its ring included", async () => {
    const scrollIntoView = scrolledIntoView({ ringShows: true });
    workingIn(null);
    listOrgs.mockRejectedValueOnce(new Error("down"));
    const user = userEvent.setup();
    render(<SettingsShell>page</SettingsShell>);

    (await within(nav()).findByRole("button", { name: "Retry" })).focus();
    scrollIntoView.mockClear();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(within(nav()).getByRole("group", { name: "Organization" })).toHaveFocus());
    const group = within(nav()).getByRole("group", { name: "Organization" });
    expect(scrollIntoView.mock.contexts).toEqual([group]);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(group.matches(ringRoom.selector)).toBe(true);
  });

  it("centres the current page's item when it fits", async () => {
    expect(await scrolledTo({ strip: 288, left: 400, width: 100 })).toBe(306);
  });

  it("brings the start of a current item wider than the strip into view, never just its middle", async () => {
    expect(await scrolledTo({ strip: 288, left: 407, width: 485 })).toBe(407);
  });
});
