import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as api from "@/api/client";
import OrganizationSettingsPage from "@/components/OrganizationSettingsPage";
import { PrimaryActionScope } from "@/components/ui/primary-action";
import { guardHeldEnter } from "@/lib/heldEnter";
import { holdEnter } from "@/lib/heldEnter.testing";
import { toast } from "@/lib/toast";
import { useAuth } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";

const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace }) }));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listOrgs: vi.fn(),
  authMe: vi.fn(),
  listOrgMembers: vi.fn(),
  listOrgInvites: vi.fn(),
  createOrgInvite: vi.fn(),
  renameOrg: vi.fn(),
  removeOrgMember: vi.fn(),
  revokeOrgInvite: vi.fn(),
  transferOrgOwnership: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  listPlatformKeys: vi.fn(),
  listWorkspaceAgents: vi.fn(async () => ({ open: false, paused: false, agents: [] })),
}));

const P: api.OrgSummary = { id: "org-p", name: "Huzefa", is_personal: true, role: "owner" };
const A: api.OrgSummary = { id: "org-a", name: "Acme", is_personal: false, role: "owner" };
const G: api.OrgSummary = { id: "org-g", name: "Globex", is_personal: false, role: "member" };
const ME = { id: "user-1", email: "huzefa@acme.test", name: "Huzefa" };
const ADA: api.OrgMember = { user_id: "user-2", email: "ada@acme.test", name: "Ada", role: "admin", joined_at: "2026-11-01T00:00:00Z" };

const listOrgs = vi.mocked(api.listOrgs);
const authMe = vi.mocked(api.authMe);
const listOrgMembers = vi.mocked(api.listOrgMembers);
const listOrgInvites = vi.mocked(api.listOrgInvites);
const unreachable = () => new Error("Can't reach the Sarati server. Check your connection, or try again in a moment.");
const serverError = () => new api.ApiError("Internal server error", 500);

const findError = () => screen.findByRole("heading", { name: "Couldn't load your workspaces" });
const queryError = () => screen.queryByRole("heading", { name: "Couldn't load your workspaces" });
const loader = () => screen.queryByRole("status", { name: "Opening organization" });
const tryAgain = () => screen.getByRole("button", { name: "Try again" });

const realLocation = window.location;
const reload = vi.fn();
const assign = vi.fn();

// The org store's in-flight load is module-wide, so a list left open would stall every later test.
const unsettled: PromiseWithResolvers<{ orgs: api.OrgSummary[] }>[] = [];
function pendingList() {
  const list = Promise.withResolvers<{ orgs: api.OrgSummary[] }>();
  list.promise.catch(() => undefined);
  unsettled.push(list);
  return list;
}

/** A fresh page load with `orgId` as the stored workspace, as after a reload. */
function inWorkspace(orgId: string | null) {
  cleanup();
  api.setActiveOrgId(orgId);
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: orgId });
}

const openPage = (orgId = "org-a") => render(<OrganizationSettingsPage orgId={orgId} />);

function mailOn(emailDelivery: boolean) {
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    providers: [],
    email_delivery: emailDelivery,
    password_reset: false,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: realLocation.origin, href: realLocation.href, reload, assign },
  });
  window.sessionStorage.clear();
  inWorkspace("org-a");
  useAuth.setState({ user: null, isProfileLoading: false });
  listOrgs.mockReset().mockResolvedValue({ orgs: [P, A, G] });
  authMe.mockReset().mockResolvedValue({ user: ME, email_verified: true, email_vouched: false, sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } } });
  listOrgMembers.mockResolvedValue({
    members: [{ user_id: ME.id, email: ME.email, name: ME.name, role: "owner", joined_at: "2026-10-01T00:00:00Z" }],
  });
  listOrgInvites.mockResolvedValue({ invites: [] });
  vi.mocked(api.listPlatformKeys).mockResolvedValue({
    keys: {
      composio_api_key: { present: false, updated_at: null, managed_by_instance: false },
      composio_webhook_secret: { present: false, updated_at: null, managed_by_instance: false },
      anthropic_api_key: { present: false, updated_at: null, managed_by_instance: false },
    },
    scope: "org",
    can_manage: true,
    composio_usage: null,
  });
  mailOn(false);
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  for (const list of unsettled.splice(0)) list.reject(new Error("the test ended"));
  await new Promise((r) => setTimeout(r, 0));
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  api.setActiveOrgId(null);
});

describe("OrganizationSettingsPage: the workspace list can't load", () => {
  it.each([
    ["the service can't be reached", unreachable],
    ["the service errors", serverError],
  ])("says so when %s, with a way to try again, instead of loading forever", async (_case, failure) => {
    listOrgs.mockRejectedValue(failure());
    openPage();

    expect(await findError()).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Sarati's server didn't answer as expected. Try again in a moment.");
    expect(tryAgain()).toBeEnabled();
    expect(loader()).not.toBeInTheDocument();
  });

  it("loads again from the keyboard, and stays on the error, ready to retry, when that fails too", async () => {
    listOrgs.mockRejectedValueOnce(serverError());
    openPage();
    expect(await findError()).toBeInTheDocument();

    const retry = pendingList();
    listOrgs.mockReturnValueOnce(retry.promise);
    await userEvent.tab();
    expect(tryAgain()).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    expect(loader()).toBeInTheDocument();
    expect(queryError()).not.toBeInTheDocument();

    retry.reject(serverError());
    expect(await findError()).toBeInTheDocument();
    expect(loader()).not.toBeInTheDocument();
    expect(tryAgain()).toHaveFocus();
    expect(listOrgs).toHaveBeenCalledTimes(2);
  });

  it("keeps the loader up for a moment after a retry that is refused at once, then shows the error", async () => {
    listOrgs.mockRejectedValue(serverError());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    openPage();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(queryError()).toBeInTheDocument();

    fireEvent.click(tryAgain());

    await act(() => vi.advanceTimersByTimeAsync(499));
    expect(listOrgs).toHaveBeenCalledTimes(2);
    expect(loader()).toBeInTheDocument();
    expect(queryError()).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(queryError()).toBeInTheDocument();
    expect(loader()).not.toBeInTheDocument();
    expect(tryAgain()).toHaveFocus();
  });

  it("shows the organization as soon as a retry gets through, without that wait", async () => {
    listOrgs.mockRejectedValueOnce(serverError()).mockResolvedValueOnce({ orgs: [P, A] });
    openPage();
    expect(await findError()).toBeInTheDocument();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(tryAgain());

    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("heading", { name: "Acme" })).toBeInTheDocument();
    expect(loader()).not.toBeInTheDocument();
    expect(queryError()).not.toBeInTheDocument();
  });

  it("shows the organization once a retry gets through, your own row included", async () => {
    listOrgs.mockRejectedValueOnce(unreachable()).mockResolvedValueOnce({ orgs: [P, A] });
    authMe.mockRejectedValueOnce(unreachable());
    openPage();
    expect(await findError()).toBeInTheDocument();

    await userEvent.click(tryAgain());

    expect(await screen.findByRole("heading", { name: "Acme" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Members" })).toBeInTheDocument();
    expect(await screen.findByText("(you)")).toBeInTheDocument();
    expect(queryError()).not.toBeInTheDocument();
    expect(listOrgs).toHaveBeenCalledTimes(2);
  });

  it("under React's development double run, the discarded run's failure shows no error while the kept run loads", async () => {
    const kept = pendingList();
    listOrgs.mockRejectedValueOnce(unreachable()).mockReturnValueOnce(kept.promise).mockResolvedValueOnce({ orgs: [P, A] });
    render(
      <StrictMode>
        <OrganizationSettingsPage orgId="org-a" />
      </StrictMode>,
    );

    await vi.waitFor(() => expect(listOrgs).toHaveBeenCalledTimes(2));
    await act(() => Promise.resolve());
    expect(queryError()).not.toBeInTheDocument();
    expect(loader()).toBeInTheDocument();

    kept.reject(unreachable());
    expect(await findError()).toBeInTheDocument();

    await userEvent.click(tryAgain());
    expect(await screen.findByRole("heading", { name: "Acme" })).toBeInTheDocument();
    expect(queryError()).not.toBeInTheDocument();
  });

  it("opens the organization once your workspaces load from elsewhere, such as the nav's Retry", async () => {
    listOrgs.mockRejectedValueOnce(serverError()).mockResolvedValue({ orgs: [P, A] });
    openPage();
    expect(await findError()).toBeInTheDocument();

    await act(() => useOrgs.getState().fetchOrgs({ force: true }));

    expect(await screen.findByRole("heading", { name: "Acme" })).toBeInTheDocument();
    expect(queryError()).not.toBeInTheDocument();
  });
});

describe("OrganizationSettingsPage: the organization you're working in", () => {
  it("shows a loader, then the organization: its name, your role and how many are in it", async () => {
    const list = pendingList();
    listOrgs.mockReturnValueOnce(list.promise);
    listOrgMembers.mockResolvedValue({ members: [{ ...ADA, user_id: ME.id, email: ME.email, name: ME.name, role: "owner" }, ADA] });
    openPage();

    expect(loader()).toBeInTheDocument();
    list.resolve({ orgs: [P, A] });
    expect(await screen.findByRole("heading", { name: "Acme" })).toBeInTheDocument();
    expect(await screen.findByText("Your role: owner · 2 members. Everyone in it shares these settings.")).toBeInTheDocument();
    expect(queryError()).not.toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("holds its sections at their anchors: members, provider keys, environments and the danger zone", async () => {
    openPage();
    await screen.findByRole("heading", { name: "Acme" });

    for (const [name, id] of [
      ["Members", "members"],
      ["Provider keys", "provider-keys"],
      ["Environments", "environments"],
      ["Danger zone", "danger-zone"],
    ]) {
      expect(screen.getByRole("region", { name })).toHaveAttribute("id", id);
    }
    expect(within(screen.getByRole("region", { name: "Environments" })).getByRole("link", { name: "Open" })).toHaveAttribute(
      "href",
      "/integrations?picker=0",
    );
    await waitFor(() => expect(api.listPlatformKeys).toHaveBeenCalledWith("org-a"));
  });

  it("never lists or offers to switch to your other organizations", async () => {
    openPage();
    await screen.findByRole("heading", { name: "Acme" });

    expect(screen.queryByText("Globex")).not.toBeInTheDocument();
    expect(screen.queryByText(/switch/i)).not.toBeInTheDocument();
  });

  it("renames it from the head with Save name, and Escape cancels without saving", async () => {
    vi.mocked(api.renameOrg).mockResolvedValue();
    const user = userEvent.setup();
    openPage();

    await user.click(await screen.findByRole("button", { name: "Rename" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Organization name")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Rename" }));
    const field = screen.getByLabelText("Organization name");
    expect(field).toHaveFocus();
    await user.clear(field);
    await user.type(field, "Acme Labs");
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, name: "Acme Labs" }] });
    await user.click(screen.getByRole("button", { name: "Save name" }));

    expect(api.renameOrg).toHaveBeenCalledWith("org-a", "Acme Labs");
    expect(await screen.findByRole("heading", { name: "Acme Labs" })).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Organization renamed", 'Now "Acme Labs"');
  });

  it("keeps focus on Save name while it renames and once that fails, holding Cancel too, so Escape still cancels", async () => {
    const renaming = Promise.withResolvers<void>();
    vi.mocked(api.renameOrg).mockReturnValueOnce(renaming.promise);
    const user = userEvent.setup();
    openPage();

    await user.click(await screen.findByRole("button", { name: "Rename" }));
    await user.type(screen.getByLabelText("Organization name"), " Labs");
    act(() => screen.getByRole("button", { name: "Save name" }).focus());
    await user.keyboard("{Enter}");
    const busy = screen.getByRole("button", { name: "Saving..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");

    await act(async () => renaming.reject(new Error("Service unavailable")));
    expect(screen.getByRole("button", { name: "Save name" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Organization name")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus();
  });

  it("keeps one blue button: the invite's, until Rename opens and its Save name takes it", async () => {
    const user = userEvent.setup();
    render(
      <PrimaryActionScope>
        <OrganizationSettingsPage orgId="org-a" />
      </PrimaryActionScope>,
    );
    const invite = await screen.findByRole("button", { name: "Create invite" });
    expect(invite).toHaveAttribute("data-variant", "ai");

    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(invite).toHaveAttribute("data-variant", "secondary");
    expect(screen.getByRole("button", { name: "Save name" })).toHaveAttribute("data-variant", "ai");

    await user.keyboard("{Escape}");
    expect(invite).toHaveAttribute("data-variant", "ai");
  });

  it("gives a member no rename, no invites and no delete, and lets them leave", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "member" }] });
    openPage();

    expect(await screen.findByText(/Your role: member/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Invite by email")).not.toBeInTheDocument();
    expect(listOrgInvites).not.toHaveBeenCalled();
    const zone = screen.getByRole("region", { name: "Danger zone" });
    expect(within(zone).getByRole("button", { name: "Leave" })).not.toHaveAttribute("aria-disabled");
    expect(within(zone).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("keeps its only owner from leaving, saying why, and offers them Delete", async () => {
    const user = userEvent.setup();
    openPage();

    const zone = await screen.findByRole("region", { name: "Danger zone" });
    const leave = await within(zone).findByRole("button", { name: "Leave" });
    await waitFor(() => expect(leave).toHaveAttribute("aria-disabled", "true"));
    await waitFor(() =>
      expect(leave).toHaveAccessibleDescription("You're the only owner. Make someone else the owner before you leave."),
    );
    await user.click(leave);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(within(zone).getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });
});

describe("OrganizationSettingsPage: Leave waits until it knows you may", () => {
  const CO_OWNER: api.OrgMember = { ...ADA, role: "owner" };
  const leaveButton = async () => within(await screen.findByRole("region", { name: "Danger zone" })).findByRole("button", { name: "Leave" });

  it("holds Leave for an owner while the members load, saying why, and opens nothing", async () => {
    const roster = Promise.withResolvers<{ members: api.OrgMember[] }>();
    listOrgMembers.mockReturnValue(roster.promise);
    const user = userEvent.setup();
    openPage();

    const leave = await leaveButton();
    expect(leave).toHaveAttribute("aria-disabled", "true");
    expect(leave).toHaveAccessibleDescription("Checking whether you can leave…");
    await user.click(leave);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    roster.resolve({ members: [{ ...ADA, user_id: ME.id, email: ME.email, name: ME.name, role: "owner" }, CO_OWNER] });
    await waitFor(() => expect(leave).not.toHaveAttribute("aria-disabled"));
    expect(leave).not.toHaveAccessibleDescription();
  });

  it("holds Leave for an owner when the members can't load, and frees it once a retry shows another owner", async () => {
    listOrgMembers.mockRejectedValueOnce(serverError());
    vi.mocked(api.removeOrgMember).mockResolvedValue();
    const user = userEvent.setup();
    openPage();

    const leave = await leaveButton();
    await waitFor(() =>
      expect(leave).toHaveAccessibleDescription("Couldn't load the members to check you aren't the only owner. Retry them above."),
    );
    expect(leave).toHaveAttribute("aria-disabled", "true");
    await user.click(leave);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.removeOrgMember).not.toHaveBeenCalled();

    listOrgMembers.mockResolvedValue({ members: [{ ...ADA, user_id: ME.id, email: ME.email, name: ME.name, role: "owner" }, CO_OWNER] });
    await user.click(within(screen.getByRole("region", { name: "Members" })).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(leave).not.toHaveAttribute("aria-disabled"));
    await user.click(leave);
    await user.click(within(await screen.findByRole("dialog", { name: "Leave organization?" })).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(api.removeOrgMember).toHaveBeenCalledWith("org-a", ME.id));
    expect(assign).toHaveBeenCalledWith("/");
  });

  it("holds Leave while it can't tell who you are, and frees it once Retry finds out", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "member" }] });
    authMe.mockRejectedValueOnce(unreachable());
    vi.mocked(api.removeOrgMember).mockResolvedValue();
    const user = userEvent.setup();
    openPage();

    const leave = await leaveButton();
    await waitFor(() => expect(leave).toHaveAccessibleDescription("Couldn't confirm who you are."));
    expect(leave).toHaveAttribute("aria-disabled", "true");
    await user.click(leave);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(within(screen.getByRole("region", { name: "Danger zone" })).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(leave).not.toHaveAttribute("aria-disabled"));
    await user.click(leave);
    await user.click(within(await screen.findByRole("dialog", { name: "Leave organization?" })).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(api.removeOrgMember).toHaveBeenCalledWith("org-a", ME.id));
  });

  it("keeps focus on Retry while it asks again and when that fails, and hands it to Leave's row once it may, so more Enters neither open Leave nor leave", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "member" }] });
    authMe.mockRejectedValueOnce(unreachable());
    const askAgain = () => {
      const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.authMe>>>();
      authMe.mockReturnValueOnce(answer.promise);
      return answer;
    };
    const user = userEvent.setup();
    openPage();

    const zone = await screen.findByRole("region", { name: "Danger zone" });
    const leave = await leaveButton();
    const failing = askAgain();
    (await within(zone).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(within(zone).getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(leave).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(authMe).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(unreachable()));
    expect(within(zone).getByRole("button", { name: "Retry" })).toHaveFocus();

    const working = askAgain();
    await user.keyboard("{Enter}");
    await act(async () => working.resolve({ user: ME, email_verified: true, email_vouched: false, sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } } }));
    expect(leave).not.toHaveAttribute("aria-disabled");
    const row = document.activeElement;
    await user.keyboard("{Enter}{Enter}{Enter}");
    expect(api.removeOrgMember).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(row).toHaveFocus();
    expect(row).toHaveAttribute("tabindex", "-1");
    expect(row).toContainElement(leave);

    await user.tab();
    expect(leave).toHaveFocus();
    expect(row).not.toHaveAttribute("tabindex");
  });

  it("leaves focus where you moved it while Retry asked again", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "admin" }] });
    authMe.mockRejectedValueOnce(unreachable());
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.authMe>>>();
    const user = userEvent.setup();
    openPage();

    const zone = await screen.findByRole("region", { name: "Danger zone" });
    const leave = await leaveButton();
    await waitFor(() => expect(leave).toHaveAccessibleDescription("Couldn't confirm who you are."));
    authMe.mockReturnValueOnce(answer.promise);
    await user.click(within(zone).getByRole("button", { name: "Retry" }));
    const email = screen.getByRole("textbox", { name: "Invite by email" });
    await user.type(email, "pat@acme.test");
    await act(async () => answer.resolve({ user: ME, email_verified: true, email_vouched: false, sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } } }));

    expect(leave).not.toHaveAttribute("aria-disabled");
    expect(email).toHaveFocus();
    expect(email).toHaveValue("pat@acme.test");
  });

  it("a failing Retry after you click away leaves focus on the page, not on the held Leave", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "member" }] });
    authMe.mockRejectedValueOnce(unreachable());
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.authMe>>>();
    const user = userEvent.setup();
    openPage();

    const zone = await screen.findByRole("region", { name: "Danger zone" });
    const leave = await leaveButton();
    await waitFor(() => expect(leave).toHaveAccessibleDescription("Couldn't confirm who you are."));
    authMe.mockReturnValueOnce(answer.promise);
    await user.click(within(zone).getByRole("button", { name: "Retry" }));
    await user.click(document.body);
    await act(async () => answer.reject(unreachable()));

    expect(within(zone).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(leave).toHaveAttribute("aria-disabled", "true");
    expect(document.body).toHaveFocus();
  });

  it("after a Retry that failed, leaves focus alone when your profile loads from elsewhere", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "member" }] });
    authMe.mockRejectedValueOnce(unreachable()).mockRejectedValueOnce(unreachable());
    const user = userEvent.setup();
    openPage();

    const zone = await screen.findByRole("region", { name: "Danger zone" });
    const leave = await leaveButton();
    await waitFor(() => expect(leave).toHaveAccessibleDescription("Couldn't confirm who you are."));
    await user.click(within(zone).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(authMe).toHaveBeenCalledTimes(2));
    (await within(zone).findByRole("button", { name: "Retry" })).blur();

    await act(() => useAuth.getState().loadMe());
    expect(leave).not.toHaveAttribute("aria-disabled");
    expect(document.body).toHaveFocus();
  });
});

describe("OrganizationSettingsPage: Enter held on an action that asks first", () => {
  const OWNER_ME: api.OrgMember = { ...ADA, user_id: ME.id, email: ME.email, name: ME.name, role: "owner" };

  beforeEach(guardHeldEnter);

  async function holdEnterOn(opener: HTMLElement) {
    const user = userEvent.setup();
    opener.focus();
    await user.keyboard("{Enter>}");
    holdEnter(6);
    await user.keyboard("{/Enter}");
    return user;
  }

  it("opens Leave's confirm but never leaves until its Leave is pressed", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "member" }] });
    vi.mocked(api.removeOrgMember).mockResolvedValue();
    openPage();

    const leave = within(await screen.findByRole("region", { name: "Danger zone" })).getByRole("button", { name: "Leave" });
    await waitFor(() => expect(leave).not.toHaveAttribute("aria-disabled"));
    const user = await holdEnterOn(leave);
    const dialog = screen.getByRole("dialog", { name: "Leave organization?" });
    expect(api.removeOrgMember).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();

    await user.tab();
    expect(within(dialog).getByRole("button", { name: "Leave" })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(api.removeOrgMember).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Make ada@acme.test the owner", "Transfer ownership?", "Transfer ownership", () => vi.mocked(api.transferOrgOwnership).mockResolvedValue(A)],
    ["Remove ada@acme.test", "Remove member?", "Remove", () => vi.mocked(api.removeOrgMember).mockResolvedValue()],
  ])("opens the confirm of %s but never sends it until its confirm is pressed", async (opener, title, confirmLabel, sent) => {
    listOrgMembers.mockResolvedValue({ members: [OWNER_ME, ADA] });
    const send = sent();
    openPage();

    const user = await holdEnterOn(await screen.findByRole("button", { name: opener }));
    const dialog = screen.getByRole("dialog", { name: title });
    expect(send).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();

    await user.tab();
    expect(within(dialog).getByRole("button", { name: confirmLabel })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(send).toHaveBeenCalledWith("org-a", ADA.user_id));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("removes once when Enter on Remove's confirm is held, never opening it again from the row", async () => {
    listOrgMembers.mockResolvedValue({ members: [OWNER_ME, ADA] });
    vi.mocked(api.removeOrgMember).mockResolvedValue();
    const user = userEvent.setup();
    openPage();

    const remove = await screen.findByRole("button", { name: "Remove ada@acme.test" });
    remove.focus();
    await user.keyboard("{Enter}");
    await user.tab();
    expect(within(screen.getByRole("dialog", { name: "Remove member?" })).getByRole("button", { name: "Remove" })).toHaveFocus();
    await user.keyboard("{Enter>}");
    holdEnter(6);
    await user.keyboard("{/Enter}");

    await waitFor(() => expect(api.removeOrgMember).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog", { name: "Remove member?" })).not.toBeInTheDocument();
  });
});

describe("OrganizationSettingsPage: a Retry in Members", () => {
  const OWNER_ME: api.OrgMember = { ...ADA, user_id: ME.id, email: ME.email, name: ME.name, role: "owner" };
  const PAT: api.OrgInvite = { id: "inv-1", email: "pat@acme.test", role: "member", token: "tok123" };
  const membersRegion = () => screen.getByRole("region", { name: "Members" });
  const retryIn = (name: "Retry" | "Retrying…") => within(membersRegion()).getByRole("button", { name });

  const heldMembers = () => {
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.listOrgMembers>>>();
    listOrgMembers.mockReturnValueOnce(answer.promise);
    return answer;
  };
  const heldInvites = () => {
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.listOrgInvites>>>();
    listOrgInvites.mockReturnValueOnce(answer.promise);
    return answer;
  };

  it("reads Retrying… and takes no second press while the members load, keeps focus when that fails, and hands it to the list once they load", async () => {
    listOrgMembers.mockRejectedValueOnce(serverError());
    const user = userEvent.setup();
    openPage();

    const failing = heldMembers();
    (await within(await screen.findByRole("region", { name: "Members" })).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(retryIn("Retrying…")).toHaveFocus();
    expect(retryIn("Retrying…")).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(listOrgMembers).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(serverError()));
    expect(retryIn("Retry")).toHaveFocus();

    const working = heldMembers();
    await user.keyboard("{Enter}");
    await act(async () => working.resolve({ members: [OWNER_ME, ADA] }));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(screen.getByRole("combobox", { name: "Role of ada@acme.test" }));
    expect(membersRegion()).not.toHaveFocus();
    await user.tab();
    expect(screen.getByRole("combobox", { name: "Role of ada@acme.test" })).toHaveFocus();
  });

  it("hands a member's focus to the list once it loads, though it holds no control", async () => {
    listOrgs.mockResolvedValue({ orgs: [P, { ...A, role: "member" }] });
    listOrgMembers.mockRejectedValueOnce(serverError());
    const user = userEvent.setup();
    openPage();

    const working = heldMembers();
    (await within(await screen.findByRole("region", { name: "Members" })).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(retryIn("Retrying…")).toHaveFocus();

    await act(async () => working.resolve({ members: [{ ...OWNER_ME, role: "member" }, { ...ADA, role: "owner" }] }));
    expect(within(membersRegion()).queryByRole("button")).not.toBeInTheDocument();
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(within(membersRegion()).getByText(/ada@acme\.test/));
  });

  it("does the same for Pending invites, handing focus to the list once they load", async () => {
    listOrgInvites.mockRejectedValueOnce(serverError());
    const user = userEvent.setup();
    openPage();

    const working = heldInvites();
    (await within(await screen.findByRole("region", { name: "Members" })).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(retryIn("Retrying…")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(listOrgInvites).toHaveBeenCalledTimes(2);

    await act(async () => working.resolve({ invites: [PAT] }));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(screen.getByRole("button", { name: "Copy invite link for pat@acme.test" }));
  });

  it("hands focus to Members when no invites are waiting after all, so a second Enter sends no invite typed meanwhile", async () => {
    listOrgInvites.mockRejectedValueOnce(serverError());
    const user = userEvent.setup();
    openPage();

    const email = await screen.findByRole("textbox", { name: "Invite by email" });
    await user.type(email, "pat@acme.test");
    (await within(membersRegion()).findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(listOrgInvites).toHaveBeenCalledTimes(2));
    await user.keyboard("{Enter}");
    expect(api.createOrgInvite).not.toHaveBeenCalled();
    await waitFor(() => expect(membersRegion()).toHaveFocus());
    expect(screen.queryByText("Pending invites")).not.toBeInTheDocument();

    await user.tab();
    expect(email).toHaveFocus();
    expect(email).toHaveValue("pat@acme.test");
    expect(membersRegion()).not.toHaveAttribute("tabindex");
  });
});

describe("OrganizationSettingsPage: removing from the keyboard", () => {
  const OWNER_ME: api.OrgMember = { ...ADA, user_id: ME.id, email: ME.email, name: ME.name, role: "owner" };
  const BOB: api.OrgMember = { ...ADA, user_id: "user-3", email: "bob@acme.test", name: "Bob", role: "member" };
  const invite = (id: string, email: string): api.OrgInvite => ({ id, email, role: "member", token: `tok-${id}` });

  async function confirmFrom(opener: HTMLElement, title: string, confirmLabel: string) {
    const user = userEvent.setup();
    opener.focus();
    await user.keyboard("{Enter}");
    await user.tab();
    expect(within(screen.getByRole("dialog", { name: title })).getByRole("button", { name: confirmLabel })).toHaveFocus();
    await user.keyboard("{Enter}");
  }

  it("hands focus to the next member's Remove once a member is removed, and to the one before once the last is", async () => {
    listOrgMembers.mockResolvedValueOnce({ members: [OWNER_ME, ADA, BOB] }).mockResolvedValueOnce({ members: [OWNER_ME, BOB] });
    vi.mocked(api.removeOrgMember).mockResolvedValue();
    openPage();

    await confirmFrom(await screen.findByRole("button", { name: "Remove ada@acme.test" }), "Remove member?", "Remove");
    await waitFor(() => expect(screen.queryByText(/ada@acme\.test/)).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove bob@acme.test" })).toHaveFocus());

    listOrgMembers.mockResolvedValueOnce({ members: [OWNER_ME] });
    await confirmFrom(screen.getByRole("button", { name: "Remove bob@acme.test" }), "Remove member?", "Remove");
    await waitFor(() => expect(screen.queryByText(/bob@acme\.test/)).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("region", { name: "Members" })).toHaveFocus());
  });

  it("hands focus to the next invite's Revoke once one is revoked, and to Members once none is left", async () => {
    const PAT = invite("inv-1", "pat@acme.test");
    const QUINN = invite("inv-2", "quinn@acme.test");
    listOrgInvites.mockResolvedValueOnce({ invites: [PAT, QUINN] }).mockResolvedValueOnce({ invites: [QUINN] });
    vi.mocked(api.revokeOrgInvite).mockResolvedValue();
    openPage();

    await confirmFrom(await screen.findByRole("button", { name: "Revoke invite for pat@acme.test" }), "Revoke invite?", "Revoke invite");
    await waitFor(() => expect(screen.queryByText("pat@acme.test")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Revoke invite for quinn@acme.test" })).toHaveFocus());

    listOrgInvites.mockResolvedValueOnce({ invites: [] });
    await confirmFrom(screen.getByRole("button", { name: "Revoke invite for quinn@acme.test" }), "Revoke invite?", "Revoke invite");
    await waitFor(() => expect(screen.queryByText("Pending invites")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("region", { name: "Members" })).toHaveFocus());
  });
});

describe("OrganizationSettingsPage: a link to another of your organizations", () => {
  it("switches you into it by reloading the same address, leaving a note for the reload", async () => {
    inWorkspace(null);
    openPage();

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(api.getActiveOrgId()).toBe("org-a");
    expect(assign).not.toHaveBeenCalled();
    expect(loader()).toBeInTheDocument();
  });

  it("after the reload, opens the page and says once that it switched", async () => {
    inWorkspace(null);
    openPage();
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));

    inWorkspace("org-a");
    openPage();
    expect(await screen.findByRole("heading", { name: "Acme" })).toBeInTheDocument();
    expect(toast.info).toHaveBeenCalledWith("Switched to Acme");

    inWorkspace("org-a");
    openPage();
    await screen.findByRole("heading", { name: "Acme" });
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  it("says it couldn't switch, with Try again, when the reload came back elsewhere, and never reloads by itself again", async () => {
    inWorkspace(null);
    openPage();
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));

    inWorkspace(null);
    openPage();
    expect(await screen.findByRole("heading", { name: "Couldn't switch to Acme" })).toBeInTheDocument();
    expect(reload).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("sends your personal workspace's id to Profile", async () => {
    openPage("org-p");

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/settings"));
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("OrganizationSettingsPage: an organization you can't open", () => {
  it.each([
    ["deleted", new api.ApiError("Organization not found", 404), "It doesn't exist — it may have been deleted."],
    ["not yours", new api.ApiError("Not a member of this organization", 403), "You aren't a member of it. An owner or admin can invite you."],
    ["unknown", unreachable(), "It was deleted, or you're no longer a member. An owner or admin can invite you again."],
  ])("says it isn't available when it is %s, why, and offers Profile, never switching", async (_case, refusal, why) => {
    listOrgMembers.mockRejectedValue(refusal);
    openPage("org-x");

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", { name: "This organization isn't available" })).toBeInTheDocument();
    expect(alert).toHaveTextContent(why);
    expect(screen.getByRole("link", { name: "Go to Profile" })).toHaveAttribute("href", "/settings");
    expect(listOrgMembers).toHaveBeenCalledWith("org-x");
    expect(reload).not.toHaveBeenCalled();
    expect(api.getActiveOrgId()).toBe("org-a");
  });
});

describe("OrganizationSettingsPage: inviting someone", () => {
  const invite = (emailed: boolean | undefined): api.OrgInvite => ({
    id: "inv-1",
    email: "pat@acme.test",
    role: "member",
    token: "tok123",
    ...(emailed === undefined ? {} : { emailed }),
  });

  async function sendTo(email: string, button: string) {
    openPage();
    await userEvent.type(await screen.findByRole("textbox", { name: "Invite by email" }), email);
    await userEvent.click(await screen.findByRole("button", { name: button }));
    return screen.findByTestId("invite-link");
  }

  it("says the invite was emailed, and still shows its link to share", async () => {
    mailOn(true);
    vi.mocked(api.createOrgInvite).mockResolvedValueOnce(invite(true));

    const card = await sendTo("pat@acme.test", "Send invite");

    expect(card).toHaveTextContent("Emailed to pat@acme.test — you can share this link too");
    expect(card).toHaveTextContent(`${window.location.origin}/join/tok123`);
    expect(listOrgInvites).toHaveBeenCalledTimes(2);
  });

  it("says when the invite couldn't be emailed, and shows its link to share instead", async () => {
    mailOn(true);
    vi.mocked(api.createOrgInvite).mockResolvedValueOnce(invite(false));

    const card = await sendTo("pat@acme.test", "Send invite");

    expect(card).toHaveTextContent("Couldn't email pat@acme.test — share this link instead");
    expect(card).toHaveTextContent(`${window.location.origin}/join/tok123`);
  });

  it("promises no email where the instance sends none, and gives the link to share", async () => {
    vi.mocked(api.createOrgInvite).mockResolvedValueOnce(invite(false));

    const card = await sendTo("pat@acme.test", "Create invite");

    expect(screen.getByText(/Creating an invite gives you a link to share/)).toBeInTheDocument();
    expect(card).toHaveTextContent("Invite for pat@acme.test");
    expect(card).not.toHaveTextContent(/email/i);
  });

  it.each([
    ["organization", "This organization has made as many invites as it can today."],
    ["invite_chain", "You and the people who share your invite chain have made as many invites as you can today, across your organizations."],
  ])("says the day's invites are spent (%s) and when to try again, and makes no link", async (limit, lead) => {
    mailOn(true);
    vi.mocked(api.createOrgInvite).mockRejectedValueOnce(
      new api.ApiError("Too many invites today.", 429, "invite_limit", { code: "invite_limit", limit }, 7200),
    );
    openPage();
    const field = await screen.findByRole("textbox", { name: "Invite by email" });
    await userEvent.type(field, "pat@acme.test");
    await userEvent.click(screen.getByRole("button", { name: "Send invite" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Daily invite limit reached",
        `${lead} Try again in 2 hours, or share an invite link you already made.`,
      ),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("invite-link")).toBeNull();
    expect(field).toHaveValue("pat@acme.test");
  });

  it("says any other refused invite failed, in the service's words", async () => {
    vi.mocked(api.createOrgInvite).mockRejectedValueOnce(new api.ApiError("That person is already a member.", 409, "already_member"));
    openPage();
    await userEvent.type(await screen.findByRole("textbox", { name: "Invite by email" }), "ada@acme.test");
    await userEvent.click(screen.getByRole("button", { name: "Create invite" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Invite failed", "That person is already a member."));
  });

  it("keeps focus on Create invite while it invites, once that fails, and once it has, held until the next address, so Tab goes on to the invite's Copy", async () => {
    const failing = Promise.withResolvers<api.OrgInvite>();
    const inviting = Promise.withResolvers<api.OrgInvite>();
    vi.mocked(api.createOrgInvite).mockReturnValueOnce(failing.promise).mockReturnValueOnce(inviting.promise);
    const user = userEvent.setup();
    openPage();
    await user.type(await screen.findByRole("textbox", { name: "Invite by email" }), "pat@acme.test");
    act(() => screen.getByRole("button", { name: "Create invite" }).focus());

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Creating..." })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Creating..." })).toHaveAttribute("aria-busy", "true");
    await act(async () => failing.reject(new Error("Service unavailable")));
    expect(screen.getByRole("button", { name: "Create invite" })).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Creating..." })).toHaveFocus();
    await act(async () => inviting.resolve(invite(false)));
    const create = await screen.findByRole("button", { name: "Create invite" });
    expect(create).toHaveFocus();
    expect(create).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(api.createOrgInvite).toHaveBeenCalledTimes(2);

    await user.tab();
    expect(within(screen.getByTestId("invite-link")).getByRole("button", { name: "Copy" })).toHaveFocus();
  });

  it("copies the invite's link from its card, sending no invite for an address typed since", async () => {
    vi.mocked(api.createOrgInvite).mockResolvedValueOnce(invite(false));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    onTestFinished(() => void Reflect.deleteProperty(navigator, "clipboard"));

    const card = await sendTo("pat@acme.test", "Create invite");
    writeText.mockClear();
    await userEvent.type(screen.getByRole("textbox", { name: "Invite by email" }), "quinn@acme.test");
    await userEvent.click(within(card).getByRole("button", { name: "Copy" }));

    expect(writeText.mock.calls).toEqual([[`${window.location.origin}/join/tok123`]]);
    expect(api.createOrgInvite).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox", { name: "Invite by email" })).toHaveValue("quinn@acme.test");
  });

  it("lists the invites still waiting, under Pending invites", async () => {
    listOrgInvites.mockResolvedValue({ invites: [{ ...invite(undefined), expires_at: "2026-12-20T00:00:00Z" }] });
    openPage();

    expect(await screen.findByText("Pending invites")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy invite link for pat@acme.test" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Revoke invite for pat@acme.test" })).toBeInTheDocument();
  });
});
