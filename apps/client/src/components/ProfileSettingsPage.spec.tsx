import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import type { OrgSummary } from "@/api/client";
import ProfileSettingsPage from "@/components/ProfileSettingsPage";
import { useAuth } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), authMe: vi.fn() }));

const authMe = vi.mocked(api.authMe);
const PERSONAL: OrgSummary = { id: "p1", name: "Me", is_personal: true, role: "owner" };
const ACME: OrgSummary = { id: "org_acme", name: "Acme Robotics", is_personal: false, role: "member" };
const ME = { user: { id: "u1", email: "ada@example.com", name: "Ada Lovelace" }, sign_in: { password: true, providers: {} } };

const realLocation = window.location;
let navigatedTo: string[];

beforeEach(() => {
  vi.clearAllMocks();
  useAuth.setState({ user: null });
  useOrgs.setState({ orgs: [PERSONAL, ACME], loaded: true, activeOrgId: null });
  navigatedTo = [];
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { ...realLocation, origin: realLocation.origin, href: realLocation.href, assign: (url: string) => void navigatedTo.push(url) },
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  api.setActiveOrgId(null);
});

describe("ProfileSettingsPage: who you're signed in as", () => {
  it("shows your name and email once they load, and a skeleton until then", async () => {
    let answer: (me: typeof ME) => void = () => undefined;
    authMe.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<ProfileSettingsPage />);

    expect(screen.getByRole("status", { name: "Loading your profile" })).toBeInTheDocument();
    answer(ME);
    const section = await screen.findByRole("region", { name: "Name and email" });
    expect(await within(section).findByText("Ada Lovelace")).toBeInTheDocument();
    expect(within(section).getByText("ada@example.com")).toBeInTheDocument();
  });

  it("says when your profile couldn't load, never an empty card, and loads it again on Retry", async () => {
    authMe.mockRejectedValueOnce(new Error("down")).mockResolvedValue(ME);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
  });

  it("keeps focus on Retry while it loads again and when that fails too", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const failing = Promise.withResolvers<typeof ME>();
    authMe.mockReturnValueOnce(failing.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    (await within(await screen.findByRole("alert")).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load your profile");
    await user.keyboard("{Enter}");
    expect(authMe).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(new Error("down")));
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
  });

  it("shows your name and email when they load from elsewhere after a failed load", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    act(() => useAuth.setState({ user: ME.user }));
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("hands focus to your name and email once a Retry gets them", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const working = Promise.withResolvers<typeof ME>();
    authMe.mockReturnValueOnce(working.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    (await within(await screen.findByRole("alert")).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();

    await act(async () => working.resolve(ME));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(screen.getByText("ada@example.com"));
  });

  it("leaves focus on the page when a Retry fails after you click away", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const failing = Promise.withResolvers<typeof ME>();
    authMe.mockReturnValueOnce(failing.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    await user.click(await within(await screen.findByRole("alert")).findByRole("button", { name: "Retry" }));
    await user.click(document.body);
    await act(async () => failing.reject(new Error("down")));

    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });
});

describe("ProfileSettingsPage: your personal workspace", () => {
  beforeEach(() => {
    useAuth.setState({ user: ME.user });
  });

  it("opens its connections and environments in place while you're in it", async () => {
    render(<ProfileSettingsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(push).toHaveBeenCalledWith("/integrations?picker=0");
    expect(navigatedTo).toEqual([]);
  });

  it("says that opening them from an organization switches you, and switches you", async () => {
    api.setActiveOrgId(ACME.id);
    useOrgs.setState({ activeOrgId: ACME.id });
    render(<ProfileSettingsPage />);

    expect(screen.getByText("You're working in Acme Robotics. Opening this switches you to your personal workspace.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Switch and open" }));
    expect(api.getActiveOrgId()).toBeNull();
    expect(navigatedTo).toEqual(["/integrations?picker=0"]);
    expect(push).not.toHaveBeenCalled();
  });
});
