import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import DeleteAccountSettings from "@/components/DeleteAccountSettings";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  previewAccountDeletion: vi.fn(),
  deleteAccount: vi.fn(),
  forgetDeletedSession: vi.fn(),
}));

const previewAccountDeletion = vi.mocked(api.previewAccountDeletion);
const deleteAccount = vi.mocked(api.deleteAccount);
const forgetDeletedSession = vi.mocked(api.forgetDeletedSession);

const realLocation = window.location;
let navigatedTo: string[];

const atSettings = (search = "") =>
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      origin: realLocation.origin,
      href: `${realLocation.origin}/settings${search}`,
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
  navigatedTo = [];
  atSettings();
  deleteAccount.mockResolvedValue();
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  vi.clearAllMocks();
});

describe("DeleteAccountSettings", () => {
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

  it("names every blocker and offers no way to confirm", async () => {
    previewAccountDeletion.mockResolvedValue(
      preview({
        blockers: [
          { code: "last_owner", org_id: "t1", org_name: "Acme", message: 'You are the last owner of "Acme".' },
          { code: "clerk_account", org_id: null, org_name: null, message: "This account signs in through Clerk." },
        ],
      }),
    );
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      'You are the last owner of "Acme".',
      "This account signs in through Clerk.",
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(deleteAccount).not.toHaveBeenCalled();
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

  it("asks a stale session to sign in again, returning to Settings", async () => {
    previewAccountDeletion.mockResolvedValue(preview({ reauth_required: true }));
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await user.click(await screen.findByRole("button", { name: "Sign in again" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(navigatedTo).toEqual(["/login?redirect_url=%2Fsettings%3Fdelete%3D1"]);
  });

  it("opens the deletion again on the return from signing in, once", async () => {
    previewAccountDeletion.mockResolvedValue(preview());
    atSettings("?delete=1");
    const replaced = vi.spyOn(window.history, "replaceState");
    render(<DeleteAccountSettings />);

    expect(await screen.findByRole("dialog", { name: "Delete your account?" })).toBeInTheDocument();
    expect(previewAccountDeletion).toHaveBeenCalledTimes(1);
    expect(replaced.mock.calls.map(([, , url]) => url)).toEqual(["/settings"]);
    replaced.mockRestore();
  });

  it("shows the check it runs on the return from signing in, and takes no second click meanwhile", async () => {
    let answer: (p: api.AccountDeletionPreview) => void = () => undefined;
    previewAccountDeletion.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    atSettings("?delete=1");
    render(<DeleteAccountSettings />);

    const button = await screen.findByRole("button", { name: "Checking..." });
    expect(button).toBeDisabled();
    answer(preview());
    expect(await screen.findByRole("dialog", { name: "Delete your account?" })).toBeInTheDocument();
    expect(previewAccountDeletion).toHaveBeenCalledTimes(1);
  });

  it("opens nothing on a plain visit to Settings", async () => {
    render(<DeleteAccountSettings />);
    await Promise.resolve();
    expect(previewAccountDeletion).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows a failed check with a retry, not an empty dialog", async () => {
    previewAccountDeletion.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    previewAccountDeletion.mockResolvedValueOnce(preview());
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    expect(await screen.findByText("Can't reach the Sarati server.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("dialog", { name: "Delete your account?" })).toBeInTheDocument();
  });
});
