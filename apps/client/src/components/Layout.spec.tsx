import { Fragment, StrictMode } from "react";
import { render, screen } from "@testing-library/react";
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
    menu.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("button", { name: /Personal/ });
    await user.tab();
    await user.tab();
    expect(screen.getByRole("button", { name: "Create organization" })).toHaveFocus();
    await user.keyboard("{Enter}");
  },
  "by pointer": async (user: UserEvent, menu: HTMLElement) => {
    await user.click(menu);
    await user.click(await screen.findByRole("button", { name: "Create organization" }));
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
