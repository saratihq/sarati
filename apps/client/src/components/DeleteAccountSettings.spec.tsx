import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { renderInApp } from "@/components/AppProviders.testing";
import DeleteAccountSettings from "@/components/DeleteAccountSettings";
import { draftKeyOf, loadDrafts, saveDraft } from "@/lib/drafts";
import { holdEnter } from "@/lib/heldEnter.testing";
import { keepInView } from "@/lib/keepInView";
import * as flow from "@/lib/providerFlow";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  previewAccountDeletion: vi.fn(),
  deleteAccount: vi.fn(),
  forgetDeletedSession: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
}));
vi.mock("@/lib/providerFlow", async (importOriginal) => ({
  ...(await importOriginal<typeof flow>()),
  beginProviderFlow: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/settings" }));
vi.mock("@/lib/keepInView", () => ({ keepInView: vi.fn(() => vi.fn()) }));

const previewAccountDeletion = vi.mocked(api.previewAccountDeletion);
const deleteAccount = vi.mocked(api.deleteAccount);
const forgetDeletedSession = vi.mocked(api.forgetDeletedSession);
const reverifyPassword = vi.mocked(api.reverifyPassword);
const beginFlow = vi.mocked(flow.beginProviderFlow);

/** How this account signs in, as the confirm-it's-you dialog reads it. */
function signsInWith({ password, sso }: { password: boolean; sso: boolean }) {
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    providers: sso ? ["oidc"] : [],
    email_delivery: false,
    password_reset: false,
  });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    email_verified: true,
    email_vouched: false,
    sign_in: { password, providers: sso ? { oidc: { connected: true, email: "me@example.com" } } : {}, two_step: { on: false, backup_codes_left: 0 } },
  });
}

const realLocation = window.location;
let navigatedTo: string[];

const atSettings = (search = "") =>
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      origin: realLocation.origin,
      href: `${realLocation.origin}/settings/security${search}`,
      assign: (url: string) => void navigatedTo.push(url),
    },
  });

const preview = (over: Partial<api.AccountDeletionPreview> = {}): api.AccountDeletionPreview => ({
  email: "me@example.com",
  own_workspaces: [{ org_id: "p1", name: "Me", personal: true, workflows: 2, connections: 1 }],
  leaves: [{ org_id: "t1", name: "Acme", role: "admin", workflows: 1, passes_to: "Ada" }],
  blockers: [],
  reauth_required: false,
  ...over,
});

beforeEach(() => {
  writeLocalSession("a-sarati-session", new Date(Date.now() + 86_400_000).toISOString());
  navigatedTo = [];
  atSettings();
  deleteAccount.mockResolvedValue();
});

afterEach(() => {
  clearLocalSession();
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  vi.clearAllMocks();
});

describe("DeleteAccountSettings", () => {
  it("sits in Security's danger zone at #delete-account, saying what deletion erases and what stays", () => {
    render(<DeleteAccountSettings />);

    const zone = screen.getByRole("region", { name: "Danger zone" });
    expect(zone).toHaveAttribute("id", "delete-account");
    expect(
      within(zone).getByText(
        "Erases your personal workspace, any organization you're the only member of, and every connection and key you hold. In organizations you share, what you made stays, shown as Deleted user.",
      ),
    ).toBeInTheDocument();
  });

  it("lists what is erased and left, deletes only on the typed email, then signs out to the after page", async () => {
    previewAccountDeletion.mockResolvedValue(preview());
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
    expect(within(dialog).getByText("Your personal workspace — 2 workflows, 1 connection")).toBeInTheDocument();
    expect(within(dialog).getByText("Acme — your 1 workflow pass to Ada")).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Delete my account" });
    expect(confirm).toBeDisabled();

    await user.type(within(dialog).getByPlaceholderText("me@example.com"), "me@example.com");
    await user.click(confirm);

    await waitFor(() => expect(navigatedTo).toEqual(["/account-deleted"]));
    expect(deleteAccount).toHaveBeenCalledWith("me@example.com");
    expect(forgetDeletedSession).toHaveBeenCalled();
  });

  it.each([
    ["deleted, this account's drafts go from this browser and another account's stay", true, [0, 1]],
    ["not deleted, every draft stays", false, [1, 1]],
  ])("once the account is %s", async (_, deleted, left) => {
    writeLocalSession(`h.${btoa(JSON.stringify({ sub: "u1" })).replace(/=+$/, "")}.s`, new Date(Date.now() + 86_400_000).toISOString());
    for (const id of ["u1", "u2"]) saveDraft(id, draftKeyOf(id, "wf_1", "a"), { ir: { nodes: [] }, name: "Orders", savedAt: "2026-12-22T09:00:00.000Z" });
    forgetDeletedSession.mockImplementationOnce(clearLocalSession);
    if (!deleted) deleteAccount.mockRejectedValueOnce(new Error("Service unavailable"));
    previewAccountDeletion.mockResolvedValue(preview());
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.type(await screen.findByPlaceholderText("me@example.com"), "me@example.com{Enter}");

    if (deleted) await waitFor(() => expect(navigatedTo).toEqual(["/account-deleted"]));
    else expect(await screen.findByText("Service unavailable")).toBeInTheDocument();
    expect(["u1", "u2"].map((id) => loadDrafts(id, "wf_1").length)).toEqual(left);
    localStorage.clear();
  });

  it("names every blocker and offers no way to confirm", async () => {
    previewAccountDeletion.mockResolvedValue(
      preview({
        blockers: [
          { code: "last_owner", org_id: "t1", org_name: "Acme", message: 'You are the last owner of "Acme".' },
          { code: "stranded_connections", org_id: "t2", org_name: "Beta", message: `You own 2 connection(s) that "Beta"'s environments rely on.` },
        ],
      }),
    );
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      'You are the last owner of "Acme".',
      `You own 2 connection(s) that "Beta"'s environments rely on.`,
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it("hands focus back to Delete account when the blockers are dismissed", async () => {
    previewAccountDeletion.mockResolvedValue(
      preview({ blockers: [{ code: "last_owner", org_id: "t1", org_name: "Acme", message: 'You are the last owner of "Acme".' }] }),
    );
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.click(await screen.findByRole("button", { name: "Dismiss" }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete account" })).toHaveFocus();
  });

  it("checks nothing more when Enter held on Dismiss hands focus to Delete account, on a page no dialog has opened on", async () => {
    previewAccountDeletion.mockResolvedValue(
      preview({ blockers: [{ code: "last_owner", org_id: "t1", org_name: "Acme", message: 'You are the last owner of "Acme".' }] }),
    );
    const user = userEvent.setup();
    renderInApp(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    (await screen.findByRole("button", { name: "Dismiss" })).focus();
    await user.keyboard("{Enter>}");
    holdEnter(6);
    await user.keyboard("{/Enter}");
    await act(async () => {});

    expect(previewAccountDeletion).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete account" })).toHaveFocus();
  });

  it("deletes on the typed email whatever its case and spacing, sending what was typed, and Enter submits it", async () => {
    previewAccountDeletion.mockResolvedValue(preview());
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
    const field = within(dialog).getByPlaceholderText("me@example.com");
    expect(field).toHaveFocus();
    await user.type(field, " Me@Example.com ");
    expect(within(dialog).getByRole("button", { name: "Delete my account" })).toBeEnabled();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(navigatedTo).toEqual(["/account-deleted"]));
    expect(deleteAccount).toHaveBeenCalledWith("Me@Example.com");
  });

  it("does nothing on Enter while the typed email is not the account's", async () => {
    previewAccountDeletion.mockResolvedValue(preview());
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
    await user.type(within(dialog).getByPlaceholderText("me@example.com"), "me@example.co{Enter}");

    expect(within(dialog).getByRole("button", { name: "Delete my account" })).toBeDisabled();
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it("has a stale session confirm it's you by password in place, then opens the deletion, never signing out", async () => {
    signsInWith({ password: true, sso: false });
    previewAccountDeletion.mockResolvedValueOnce(preview({ reauth_required: true }));
    previewAccountDeletion.mockResolvedValueOnce(preview());
    reverifyPassword.mockRejectedValueOnce(new api.ApiError("That password does not match this account.", 401, "invalid_credentials"));
    reverifyPassword.mockResolvedValueOnce();
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    expect(within(confirm).getByRole("button", { name: "Confirm" })).toBeDisabled();
    await user.type(await within(confirm).findByLabelText("Password"), "wrong{Enter}");
    expect(await within(confirm).findByRole("alert")).toHaveTextContent("That isn't your password, or password checks are paused");
    await user.clear(within(confirm).getByLabelText("Password"));
    await user.type(within(confirm).getByLabelText("Password"), "right");
    await user.click(within(confirm).getByRole("button", { name: "Confirm" }));

    expect(await screen.findByRole("dialog", { name: "Delete your account?" })).toBeInTheDocument();
    expect(reverifyPassword.mock.calls).toEqual([["wrong"], ["right"]]);
    expect(forgetDeletedSession).not.toHaveBeenCalled();
    expect(navigatedTo).toEqual([]);
  });

  it("confirms it's you through single sign-on when the account has no password, coming back to the deletion", async () => {
    signsInWith({ password: false, sso: true });
    previewAccountDeletion.mockResolvedValue(preview({ reauth_required: true }));
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.click(await within(confirm).findByRole("button", { name: "Continue with single sign-on" }));

    expect(beginFlow).toHaveBeenCalledWith("oidc", { purpose: "reverify", returnTo: "/settings/security?delete=1" });
    expect(within(confirm).queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("asks again in place when the confirmation lapsed before the delete was sent", async () => {
    signsInWith({ password: true, sso: true });
    previewAccountDeletion.mockResolvedValue(preview());
    deleteAccount.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"));
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
    await user.type(within(dialog).getByPlaceholderText("me@example.com"), "me@example.com{Enter}");

    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    expect(await within(confirm).findByRole("button", { name: "Continue with single sign-on" })).toBeInTheDocument();
    expect(within(confirm).getByRole("button", { name: "Confirm" })).toBeInTheDocument();
    expect(forgetDeletedSession).not.toHaveBeenCalled();
  });

  it("opens the deletion again on the return from signing in, once, holding the danger zone in view while the page loads", async () => {
    previewAccountDeletion.mockResolvedValue(preview());
    atSettings("?delete=1");
    const replaced = vi.spyOn(window.history, "replaceState");
    render(<DeleteAccountSettings />);

    expect(await screen.findByRole("dialog", { name: "Delete your account?" })).toBeInTheDocument();
    expect(previewAccountDeletion).toHaveBeenCalledTimes(1);
    expect(replaced.mock.calls.map(([, , url]) => url)).toEqual(["/settings/security"]);
    expect(keepInView).toHaveBeenCalledWith("delete-account");
    replaced.mockRestore();
  });

  it("shows the check it runs on the return from signing in, and takes no second click meanwhile", async () => {
    let answer: (p: api.AccountDeletionPreview) => void = () => undefined;
    previewAccountDeletion.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    atSettings("?delete=1");
    render(<DeleteAccountSettings />);

    const button = await screen.findByRole("button", { name: "Checking..." });
    expect(button).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(button);
    answer(preview());
    expect(await screen.findByRole("dialog", { name: "Delete your account?" })).toBeInTheDocument();
    expect(previewAccountDeletion).toHaveBeenCalledTimes(1);
  });

  it("opens nothing on a plain visit to Settings", async () => {
    render(<DeleteAccountSettings />);
    await Promise.resolve();
    expect(previewAccountDeletion).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(keepInView).not.toHaveBeenCalled();
  });

  it("holds its Retry, reading Retrying…, and Delete account while the check runs again, then hands focus to the card, where more Enters check nothing", async () => {
    previewAccountDeletion.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const answer = Promise.withResolvers<api.AccountDeletionPreview>();
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    previewAccountDeletion.mockReturnValueOnce(answer.promise);
    (await screen.findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Checking..." })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(previewAccountDeletion).toHaveBeenCalledTimes(2);

    await act(async () => answer.resolve(preview({ blockers: [{ code: "last_owner", org_id: "t1", org_name: "Acme", message: "Hand Acme to someone first." }] })));
    const card = document.activeElement;
    await user.keyboard("{Enter}{Enter}");
    expect(previewAccountDeletion).toHaveBeenCalledTimes(2);
    expect(card).toHaveFocus();
    expect(card).toHaveAttribute("tabindex", "-1");
    expect(card).toContainElement(screen.getByText("Hand Acme to someone first."));

    await user.tab();
    expect(screen.getByRole("button", { name: "Delete account" })).toHaveFocus();
    expect(card).not.toHaveAttribute("tabindex");
  });

  it("keeps focus on Delete account while it checks, taking no second press, then hands it to the card when blockers come back, where more Enters check nothing", async () => {
    const answer = Promise.withResolvers<api.AccountDeletionPreview>();
    previewAccountDeletion.mockReturnValueOnce(answer.promise);
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    screen.getByRole("button", { name: "Delete account" }).focus();
    await user.keyboard("{Enter}");
    const opener = screen.getByRole("button", { name: "Checking..." });
    expect(opener).toHaveFocus();
    expect(opener).toBeEnabled();
    expect(opener).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(previewAccountDeletion).toHaveBeenCalledTimes(1);

    await act(async () => answer.resolve(preview({ blockers: [{ code: "last_owner", org_id: "t1", org_name: "Acme", message: "Hand Acme to someone first." }] })));
    const card = document.activeElement;
    await user.keyboard("{Enter}{Enter}");
    expect(previewAccountDeletion).toHaveBeenCalledTimes(1);
    expect(card).toHaveFocus();
    expect(card).toHaveAttribute("tabindex", "-1");
    expect(card).toContainElement(screen.getByText("Hand Acme to someone first."));

    await user.tab();
    expect(screen.getByRole("button", { name: "Delete account" })).toHaveFocus();
  });

  it("keeps focus on Delete account when its check fails, with Retry next", async () => {
    previewAccountDeletion.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    screen.getByRole("button", { name: "Delete account" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Can't reach the Sarati server.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete account" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
  });

  it("hands focus to the card when the deletion meets a blocker that came up after the check", async () => {
    previewAccountDeletion.mockResolvedValueOnce(preview());
    previewAccountDeletion.mockResolvedValueOnce(preview({ blockers: [{ code: "last_owner", org_id: "t1", org_name: "Acme", message: "Hand Acme to someone first." }] }));
    deleteAccount.mockRejectedValueOnce(new api.ApiError("Your account can't be deleted yet.", 409, "account_deletion_blocked"));
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    screen.getByRole("button", { name: "Delete account" }).focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
    await user.type(within(dialog).getByPlaceholderText("me@example.com"), "me@example.com{Enter}");

    await waitFor(() => expect(document.activeElement).toHaveAttribute("tabindex", "-1"));
    expect(document.activeElement).toContainElement(screen.getByText("Hand Acme to someone first."));
    await user.keyboard("{Enter}");
    expect(previewAccountDeletion).toHaveBeenCalledTimes(2);
    expect(navigatedTo).toEqual([]);
  });

  it("leaves focus where you moved it while the deletion was sent, when it meets a blocker", async () => {
    previewAccountDeletion.mockResolvedValueOnce(preview());
    previewAccountDeletion.mockResolvedValueOnce(preview({ blockers: [{ code: "last_owner", org_id: "t1", org_name: "Acme", message: "Hand Acme to someone first." }] }));
    const sent = Promise.withResolvers<void>();
    deleteAccount.mockReturnValueOnce(sent.promise);
    const user = userEvent.setup();
    render(
      <>
        <DeleteAccountSettings />
        <button type="button">Elsewhere</button>
      </>,
    );

    screen.getByRole("button", { name: "Delete account" }).focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
    await user.type(within(dialog).getByPlaceholderText("me@example.com"), "me@example.com{Enter}");
    expect(screen.getByRole("button", { name: "Deleting..." })).toHaveFocus();
    await user.tab();
    await act(async () => sent.reject(new api.ApiError("Your account can't be deleted yet.", 409, "account_deletion_blocked")));

    expect(await screen.findByRole("button", { name: "Delete account" })).toBeInTheDocument();
    expect(screen.getByText("Hand Acme to someone first.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
  });

  it("leaves focus on the page when a Retry fails after you click away", async () => {
    previewAccountDeletion.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const answer = Promise.withResolvers<api.AccountDeletionPreview>();
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    previewAccountDeletion.mockReturnValueOnce(answer.promise);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await user.click(document.body);
    await act(async () => answer.reject(new Error("Still can't reach the Sarati server.")));

    expect(await screen.findByText("Still can't reach the Sarati server.")).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it("shows a failed check with a retry, not an empty dialog", async () => {
    previewAccountDeletion.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    previewAccountDeletion.mockResolvedValueOnce(preview());
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    expect(await screen.findByText("Can't reach the Sarati server.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });
});
